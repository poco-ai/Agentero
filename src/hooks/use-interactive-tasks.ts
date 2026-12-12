import { useEffect } from "react";
import { startTaskRuntime } from "@/lib/core/tasks";
import { isTauri } from "@/lib/core/tauri";
import { registerImportTaskExecutor } from "@/lib/paper/import/import-tasks";
import { registerLibraryTaskExecutors } from "@/lib/paper/library-tasks";
import { registerLayoutTaskExecutor } from "@/lib/pdf/layout/enqueue-paper-layout";
import { registerLayoutTranslateTaskExecutor } from "@/lib/pdf/layout/headless-translate";
import { notifySystem } from "@/lib/system/notifications";

/** A popout can own its dialogs and import callbacks. Only full workspaces
 * accept background layout and translation offers. */
export function useInteractiveTasks(workspace = false) {
	useEffect(() => {
		if (!isTauri()) return;
		registerImportTaskExecutor();
		registerLibraryTaskExecutors();
		if (workspace) {
			registerLayoutTaskExecutor();
			registerLayoutTranslateTaskExecutor();
		}
		return startTaskRuntime(notifySystem);
	}, [workspace]);
}
