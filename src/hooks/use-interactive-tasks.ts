import { useEffect } from "react";
import { registerActiveVaultLookup } from "@/lib/core/job-center";
import { startTaskRuntime } from "@/lib/core/tasks";
import { isTauri } from "@/lib/core/tauri";
import {
	currentWindowLabel,
	isWorkspaceWindowLabel,
} from "@/lib/core/window-label";
import { registerImportTaskExecutor } from "@/lib/paper/import/import-tasks";
import { registerLibraryTaskExecutors } from "@/lib/paper/library-tasks";
import { registerLayoutTaskExecutor } from "@/lib/pdf/layout/enqueue-paper-layout";
import { registerLayoutTranslateTaskExecutor } from "@/lib/pdf/layout/headless-translate";
import { notifySystem } from "@/lib/system/notifications";
import { getVaultPath } from "@/lib/vault/store";

/**
 * Gate JobCenter executor registration and HUD projection by window role:
 * - Full workspace windows (`main`, `agentero-*`, mounting
 *   `<BackgroundTasksPanel />` and `<AppDialogs />`): project HUD rows, listen
 *   for byte progress, register all interactive & background executors, and
 *   recover already-running unowned offers on mount.
 * - Popouts (`doc-*`, `feature-*`): never project unused HUD tasks, never
 *   listen for byte progress, never register library/layout/translate
 *   executors, and never claim already-running unowned offers; only handle
 *   targeted `job:offer` events for window-owned `import` jobs initiated by
 *   this popout (e.g. PDF citation import or Agent composer PDF import).
 */
export function useInteractiveTasks(workspace = false) {
	useEffect(() => {
		if (!isTauri()) return;
		const isWorkspace =
			workspace && isWorkspaceWindowLabel(currentWindowLabel());
		registerActiveVaultLookup(getVaultPath);
		registerImportTaskExecutor();
		if (isWorkspace) {
			registerLibraryTaskExecutors();
			registerLayoutTaskExecutor();
			registerLayoutTranslateTaskExecutor();
		}
		return startTaskRuntime({
			notify: isWorkspace ? notifySystem : undefined,
			projectHud: isWorkspace,
			claimExisting: isWorkspace,
		});
	}, [workspace]);
}
