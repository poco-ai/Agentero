import { useEffect } from "react";
import {
	registerActiveVaultLookup,
	verifyJobExecutors,
} from "@/lib/jobs/job-center";
import { startTaskRuntime } from "@/lib/jobs/tasks";
import { isTauri } from "@/lib/platform/tauri";
import { getVaultPath } from "@/lib/vault/store";
import { registerImportTaskExecutor } from "@/lib/workspace/papers/import-tasks";

/**
 * Popout window (`doc-*`, `feature-*`) JobCenter runtime:
 * never projects unused HUD tasks, never listens for byte progress, never
 * registers library/layout/translate executors, and never claims already-
 * running unowned offers; only handles targeted `job:offer` events for
 * window-owned `import` jobs initiated by this popout (e.g. PDF citation
 * import or Agent composer PDF import).
 *
 * Full workspace windows use `useWorkspaceInteractiveTasks` instead.
 */
export function useInteractiveTasks(): void {
	useEffect(() => {
		if (!isTauri()) return;
		registerActiveVaultLookup(getVaultPath);
		registerImportTaskExecutor();
		verifyJobExecutors(false);
		return startTaskRuntime({
			notify: undefined,
			projectHud: false,
			claimExisting: false,
		});
	}, []);
}
