import i18n from "@/i18n";
import {
	backgroundTasksStore,
	completeBackgroundTask,
	failBackgroundTask,
	registerBackgroundTaskCancelHandler,
	releaseBackgroundTaskCancelHandler,
	startBackgroundTask,
	updateBackgroundTask,
} from "@/lib/core/background-tasks";
import { commands } from "@/lib/core/bindings";
import { isTauri } from "@/lib/core/tauri";

const TASK_ID = "cookie-import";

let listening = false;
export function ensureCookieImportListener() {
	if (listening || !isTauri()) return;
	listening = true;
	void import("@tauri-apps/api/event").then(({ listen }) => {
		listen<{ done: number; total: number }>(
			"cookie-import:progress",
			({ payload }) => {
				const pct =
					payload.total > 0
						? Math.round((payload.done / payload.total) * 100)
						: null;
				const existing = backgroundTasksStore
					.getState()
					.tasks.find((t) => t.id === TASK_ID);
				if (existing?.status === "cancelled") return;
				if (
					!existing ||
					existing.status === "completed" ||
					existing.status === "failed"
				) {
					startBackgroundTask({
						id: TASK_ID,
						kind: "cookieImport",
						title: i18n.t("app:sidebarBrowser.cookieImporting"),
						icon: "fileUp",
						progress: pct,
					});
					registerBackgroundTaskCancelHandler(TASK_ID, () => {
						void commands.sidebarBrowserCookieCommand("", {
							kind: "cancelImport",
						});
					});
				} else {
					updateBackgroundTask(TASK_ID, {
						progress: pct,
						detail: `${payload.done} / ${payload.total}`,
					});
				}
			},
		);
		listen<{
			cancelled: boolean;
			imported: number;
			skipped: number;
			failed: number;
		}>("cookie-import:finished", ({ payload }) => {
			releaseBackgroundTaskCancelHandler(TASK_ID);
			if (payload.cancelled) {
				updateBackgroundTask(TASK_ID, {
					status: "cancelled",
					detail: i18n.t("app:tasks.cancelled"),
				});
			} else if (payload.failed > 0 && payload.imported === 0) {
				failBackgroundTask(
					TASK_ID,
					i18n.t("app:sidebarBrowser.cookieImportResult", payload),
				);
			} else {
				completeBackgroundTask(
					TASK_ID,
					i18n.t("app:sidebarBrowser.cookieImportResult", payload),
				);
			}
		});
	});
	// Query Host for in-flight import (covers settings reopen mid-import).
	void commands
		.sidebarBrowserCookieCommand("", { kind: "importStatus" })
		.then((res) => {
			if (
				res.status === "ok" &&
				res.data.kind === "importStatus" &&
				res.data.data.importing
			) {
				const { done, total } = res.data.data;
				const pct = total > 0 ? Math.round((done / total) * 100) : null;
				startBackgroundTask({
					id: TASK_ID,
					kind: "cookieImport",
					title: i18n.t("app:sidebarBrowser.cookieImporting"),
					icon: "fileUp",
					progress: pct,
				});
				registerBackgroundTaskCancelHandler(TASK_ID, () => {
					void commands.sidebarBrowserCookieCommand("", {
						kind: "cancelImport",
					});
				});
			}
		});
}

export function isCookieImportRunning(): boolean {
	ensureCookieImportListener();
	return backgroundTasksStore
		.getState()
		.tasks.some(
			(t) =>
				t.id === TASK_ID && (t.status === "running" || t.status === "queued"),
		);
}

export function runCookieImport(
	viewId: string,
	token: string,
	domains: string[],
	onDone?: () => void,
): void {
	ensureCookieImportListener();
	startBackgroundTask({
		id: TASK_ID,
		kind: "cookieImport",
		title: i18n.t("app:sidebarBrowser.cookieImporting"),
		icon: "fileUp",
		progress: 0,
	});
	registerBackgroundTaskCancelHandler(TASK_ID, () => {
		void commands.sidebarBrowserCookieCommand("", { kind: "cancelImport" });
	});
	void commands
		.sidebarBrowserCookieCommand(viewId, { kind: "import", token, domains })
		.finally(() => {
			onDone?.();
		});
}
