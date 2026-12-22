/** The Host owns the task row and cancellation. The initiating Doctor view
 * also consumes package-manager progress for its inline indicator. */
import { events } from "@/generated/bindings";
import { doctorInstallNode, type NodeInstallResult } from "@/lib/doctor/api";
import {
	getBackgroundTasksSnapshot,
	isBackgroundTaskCancelledError,
	updateBackgroundTask,
} from "@/lib/jobs/background-tasks";
import { isTauri } from "@/lib/platform/tauri";
import { listenEventSafe } from "@/lib/platform/tauri-events";

/**
 * Broadcast after a successful install so panes that mounted earlier (Agent
 * settings notice, lifecycle guards) re-probe Node/npm and rescan the catalog
 * instead of keeping a stale "Node.js required" state.
 */
export const HOST_NODE_INSTALLED_EVENT = "agentero:host-node-installed";

function broadcastHostNodeInstalled(): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent(HOST_NODE_INSTALLED_EVENT));
}

/** True while a Node install row is already queued or running. */
function nodeInstallActive(): boolean {
	return getBackgroundTasksSnapshot().tasks.some(
		(task) =>
			task.kind === "nodeInstall" &&
			(task.status === "queued" || task.status === "running"),
	);
}

/**
 * Install Node.js (which bundles npm) as a task-panel row.
 *
 * Resolves with the Host result, or `null` when the environment is not desktop,
 * an install is already running, or the user cancelled. Callers own any
 * success / failure toast so the Doctor panel (which shows its own inline
 * notice) can stay silent.
 */
export async function installNodeInBackground(
	onProgress?: (progress: number | null) => void,
): Promise<NodeInstallResult | null> {
	if (!isTauri()) return null;
	if (nodeInstallActive()) return null;
	const taskId = `node-install-${Date.now().toString(36)}`;
	const stopProgress = listenEventSafe(
		events.agentLifecycleProgress,
		(payload) => {
			if (payload.taskId !== taskId) return;
			onProgress?.(payload.progress);
			const row = getBackgroundTasksSnapshot().tasks.find(
				(task) => task.kind === "nodeInstall" && task.status === "running",
			);
			if (row) updateBackgroundTask(row.id, { progress: payload.progress });
		},
	);
	try {
		const result = await doctorInstallNode(taskId);
		if (result.outcome === "installed") broadcastHostNodeInstalled();
		return result;
	} catch (error) {
		if (isBackgroundTaskCancelledError(error)) return null;
		throw error;
	} finally {
		stopProgress();
	}
}
