import {
	type BrowserCookieCommand,
	type CookieImportFinishedEvent,
	type CookieImportProgressEvent,
	commands,
	events,
} from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import {
	backgroundTasksStore,
	completeBackgroundTask,
	confirmBackgroundTaskCancelled,
	failBackgroundTask,
	isFinishedBackgroundTask,
	removeBackgroundTask,
	startBackgroundTask,
	updateBackgroundTask,
} from "@/lib/jobs/background-tasks";
import { callCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
import { notifyError } from "@/lib/platform/notify";

function command(action: BrowserCookieCommand, viewId = "") {
	return callCommand(() =>
		commands.sidebarBrowserCookieCommand(viewId, action),
	);
}

function row(id: string) {
	return backgroundTasksStore.getState().tasks.find((task) => task.id === id);
}

function start(id?: string) {
	return startBackgroundTask({
		id,
		kind: "cookieImport",
		title: i18n.t("app:sidebarBrowser.cookieImporting"),
		icon: "fileUp",
		progress: 0,
	});
}

function progress({ id, done, total }: CookieImportProgressEvent) {
	const existing = row(id);
	if (
		existing &&
		(existing.kind !== "cookieImport" || isFinishedBackgroundTask(existing))
	)
		return;
	if (!existing) start(id);
	updateBackgroundTask(id, {
		progress: total ? Math.round((done / total) * 100) : null,
		detail: `${done} / ${total}`,
		onCancel: () => {
			void command({ kind: "cancelImport", id }).catch((error) => {
				updateBackgroundTask(id, { cancelPending: false });
				notifyError(errorText(error));
			});
		},
	});
}

function finish(result: CookieImportFinishedEvent) {
	const { id, error, cancelled, failed } = result;
	const task = row(id);
	if (task?.kind !== "cookieImport" || isFinishedBackgroundTask(task)) return;
	const counts = i18n.t("app:sidebarBrowser.cookieImportResult", result);
	if (error || failed)
		failBackgroundTask(id, error ? `${counts} · ${error}` : counts);
	else if (cancelled) confirmBackgroundTaskCancelled(id);
	else completeBackgroundTask(id, counts);
}

// Shared by the workspace, standalone settings and the submitting command.
// The command keeps its listeners alive across dismissal of the preview.
function observe() {
	let stopped = false;
	let received = false;
	// Install the terminal listener first. A window joining mid-import must
	// never see a progress event whose matching finish it could have missed.
	const finished = events.cookieImportFinished.listen(({ payload }) => {
		if (stopped) return;
		received = true;
		finish(payload);
	});
	const cleanup = [toSafeDisposer(finished)];
	const ready = finished.then(async () => {
		if (stopped) return;
		const running = events.cookieImportProgress.listen(({ payload }) => {
			if (stopped) return;
			received = true;
			progress(payload);
		});
		cleanup.push(toSafeDisposer(running));
		await running;
	});
	const stop = () => {
		stopped = true;
		for (const dispose of cleanup) dispose();
	};
	void ready.catch(() => {
		stop();
		if (projection?.ready === ready) projection = undefined;
	});
	void ready
		.then(async () => {
			if (stopped) return;
			received = false;
			const status = await command({ kind: "importStatus" });
			if (stopped || received || status.kind !== "importStatus") return;
			const { id, done, total } = status.data;
			if (id) progress({ id, done, total });
		})
		.catch((error) => {
			logger.warn("Cookie import status unavailable", {
				error: errorText(error),
			});
		});
	return { ready, stop, refs: 0 };
}

let projection: ReturnType<typeof observe> | undefined;

export function startCookieImportProjection(): () => void {
	if (!isTauri()) return () => {};
	projection ??= observe();
	const current = projection;
	current.refs++;
	return () => {
		if (--current.refs || projection !== current) return;
		current.stop();
		projection = undefined;
		for (const task of backgroundTasksStore.getState().tasks) {
			if (task.kind === "cookieImport" && !isFinishedBackgroundTask(task))
				removeBackgroundTask(task.id);
		}
	};
}

export function isCookieImportRunning(): boolean {
	return backgroundTasksStore
		.getState()
		.tasks.some(
			(task) => task.kind === "cookieImport" && !isFinishedBackgroundTask(task),
		);
}

export function runCookieImport(
	viewId: string,
	token: string,
	domains: string[],
	onDone?: () => void,
): void {
	const dispose = startCookieImportProjection();
	const id = start();
	void (async () => {
		try {
			await projection?.ready;
			const result = await command(
				{ kind: "import", id, token, domains },
				viewId,
			);
			// Use the command reply if the event could not be delivered.
			if (result.kind !== "imported")
				throw new Error(i18n.t("app:sidebarBrowser.cookieFailed"));
			finish({ id, error: null, ...result.data });
		} catch (error) {
			const task = row(id);
			if (task && !isFinishedBackgroundTask(task))
				failBackgroundTask(id, errorText(error));
			notifyError(i18n.t("app:sidebarBrowser.cookieFailed"), {
				description: errorText(error),
			});
			void command({ kind: "discard", token }, viewId).catch(() => undefined);
		} finally {
			dispose();
			onDone?.();
		}
	})();
}
