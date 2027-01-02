/**
 * App bootstrap effects: restored-vault validation, lifecycle handler
 * registration + wire bridge (per-vault side effects run via the
 * `vault:opened` scope), and the JobCenter executor subscriptions. Store
 * seeding happens in `boot()` before first paint, and theme / locale / chrome
 * sync lives in `<WindowChromeSync />`.
 */

import { useEffect } from "react";
import { registerLifecycleHandlers } from "@/app/bootstrap/lifecycle";
import { useCatalogChanges } from "@/hooks/use-catalog-changes";
import { useInstitutionProxyHealth } from "@/hooks/use-institution-proxy-health";
import { useUiRequest } from "@/hooks/use-ui-request";
import { useVaultOpenRequest } from "@/hooks/use-vault-open-request";
import { useWorkspaceCli } from "@/hooks/use-workspace-cli";
import { useWorkspaceInteractiveTasks } from "@/hooks/use-workspace-interactive-tasks";
import { startActivityTracking } from "@/lib/activity";
import { initLifecycleBridge, lifecycle } from "@/lib/lifecycle";
import { loadCustomProperties } from "@/lib/paper/custom-properties-store";
import { startConnectorProgressRelay } from "@/lib/paper/import/connector-tasks";
import { startJobCompletionRefresh } from "@/lib/paper/job-refresh";
import { refreshLibrary } from "@/lib/paper/library-store";
import { perfActive } from "@/lib/platform/perf";
import { isTauri } from "@/lib/platform/tauri";
import { startSyncTaskProjection } from "@/lib/sync/task-projection";
import { startCookieImportProjection } from "@/lib/web-view/cookie-import-task";
import { activeReadingPath } from "@/lib/workspace/navigation";
import { startPerfRun } from "@/lib/workspace/perf-run";
// Side-effect: register catalog title lookup for JobCenter task subjects.
import "@/lib/paper/task-label";
import { setTree, setTreeLoading, vaultStore } from "@/lib/vault/store";
import { validateRestoredVault } from "@/lib/workspace/vault-actions";

export function useAppBootstrap(): void {
	useCatalogChanges();
	useInstitutionProxyHealth();
	// CLI / deep-link: agentero open <path> → vault:open-request
	useVaultOpenRequest();
	// CLI / deep-link: agentero paper open / agentero ui … → ui:request
	useUiRequest();
	useWorkspaceCli();

	useEffect(() => {
		if (perfActive()) return;
		return startActivityTracking(activeReadingPath);
	}, []);

	// Validate the restored local Vault before restoring its tree and tabs.
	useEffect(() => {
		void validateRestoredVault();
	}, []);

	// Register lifecycle handlers, then bridge Tauri wire events into the bus.
	useEffect(() => {
		const unregister = registerLifecycleHandlers();
		if (!isTauri()) return unregister;
		const dispose = initLifecycleBridge();
		return () => {
			dispose();
			unregister();
		};
	}, []);

	// Observe every switch, including A → B → A within a single React render.
	useEffect(() => {
		function open(vaultPath: string | null) {
			if (vaultPath)
				return lifecycle.emitScoped("vault:opened", {
					vaultId: vaultPath,
					timestamp: Date.now(),
				});
			setTree([]);
			setTreeLoading(false);
			void refreshLibrary();
			void loadCustomProperties();
		}
		let release = open(vaultStore.getState().vaultPath);
		const unsubscribe = vaultStore.subscribe(({ vaultPath }, previous) => {
			if (vaultPath === previous.vaultPath) return;
			release?.();
			release = open(vaultPath);
		});
		return () => {
			unsubscribe();
			release?.();
		};
	}, []);

	useWorkspaceInteractiveTasks();
	useEffect(() => {
		if (!isTauri()) return;
		const disposeCookies = startCookieImportProjection();
		const disposeConnector = startConnectorProgressRelay();
		const disposeRefresh = startJobCompletionRefresh();
		const disposeSyncProjection = startSyncTaskProjection();
		return () => {
			disposeCookies();
			disposeConnector();
			disposeRefresh();
			disposeSyncProjection();
		};
	}, []);

	useEffect(() => {
		startPerfRun();
	}, []);
}
