import { useEffect } from "react";
import {
	registerActiveVaultLookup,
	verifyJobExecutors,
} from "@/lib/jobs/job-center";
import { startTaskRuntime } from "@/lib/jobs/tasks";
import { registerLibraryTaskExecutors } from "@/lib/paper/library-tasks";
import { registerPaperReadTaskExecutor } from "@/lib/paper/reader";
import { registerLayoutTaskExecutor } from "@/lib/pdf/layout/enqueue-paper-layout";
import { registerLayoutTranslateTaskExecutor } from "@/lib/pdf/layout/headless-translate";
import { isTauri } from "@/lib/platform/tauri";
import {
	currentWindowLabel,
	isWorkspaceWindowLabel,
} from "@/lib/platform/window-label";
import { notifySystem } from "@/lib/system/notifications";
import { getVaultPath } from "@/lib/vault/store";
import { registerPaperReviewTaskExecutor } from "@/lib/workspace/agent/paper-review";
import { registerImportTaskExecutor } from "@/lib/workspace/papers/import-tasks";

/**
 * Full workspace window JobCenter executor registration and HUD projection
 * (`main`, `agentero-*`). Kept separate from `useInteractiveTasks` so popout
 * windows (`doc-*`, `feature-*`) never statically pull layout/PDFium/reader
 * executors into their bundle.
 */
export function useWorkspaceInteractiveTasks(): void {
	useEffect(() => {
		if (!isTauri()) return;
		const isWorkspace = isWorkspaceWindowLabel(currentWindowLabel());
		registerActiveVaultLookup(getVaultPath);
		registerImportTaskExecutor();
		if (isWorkspace) {
			registerLibraryTaskExecutors();
			registerLayoutTaskExecutor();
			registerLayoutTranslateTaskExecutor();
			registerPaperReadTaskExecutor();
			registerPaperReviewTaskExecutor();
		}
		verifyJobExecutors(isWorkspace);
		return startTaskRuntime({
			notify: isWorkspace ? notifySystem : undefined,
			projectHud: isWorkspace,
			claimExisting: isWorkspace,
		});
	}, []);
}
