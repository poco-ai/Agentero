/** The Host owns the attachment writer. Rows observe each attempt without a
 * second job or a cancel button that only stops forwarding progress. */

import { type ConnectorProgress, events } from "@/generated/bindings";
import i18n from "@/i18n";
import { matchesVault } from "@/lib/core/path";
import {
	completeBackgroundTask,
	failBackgroundTask,
	getBackgroundTasksSnapshot,
	removeBackgroundTask,
	startBackgroundTask,
} from "@/lib/jobs/background-tasks";
import { connectorGetStatus } from "@/lib/paper/import/connector";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
import { currentWindowLabel } from "@/lib/platform/window-label";
import { notifySystem } from "@/lib/system/notifications";
import { getVaultPath, vaultStore } from "@/lib/vault/store";

function project(event: ConnectorProgress) {
	if (!event.key || !matchesVault(getVaultPath(), event.vaultPath)) return;
	const id = `connector:${event.key}`;
	const row = getBackgroundTasksSnapshot().tasks.find((t) => t.id === id);
	if (row && row.status !== "running") return;
	const title = event.title.trim() || i18n.t("app:tasks.connector");
	const detail = event.detail?.trim();
	startBackgroundTask({
		id,
		kind: "connectorSync",
		title,
		detail,
		progress: event.progress,
	});
	if (event.status === "running") return;
	const error =
		event.error?.trim() || detail || i18n.t("app:tasks.connectorFailed");
	if (event.status === "failed") failBackgroundTask(id, error);
	else
		completeBackgroundTask(id, detail || i18n.t("app:tasks.connectorComplete"));

	if (event.windowLabel === currentWindowLabel()) {
		const status =
			event.status === "failed"
				? i18n.t("app:notifications.failedWith", { error })
				: i18n.t("app:notifications.done");
		void notifySystem({
			title: i18n.t("app:notifications.connectorTitle"),
			body: `${title} · ${status}`,
			key: id,
		});
	}
}

function clearRows() {
	for (const row of getBackgroundTasksSnapshot().tasks) {
		if (row.kind === "connectorSync") removeBackgroundTask(row.id);
	}
}

export function startConnectorProgressRelay(): () => void {
	if (!isTauri()) return () => {};
	let disposed = false;
	// Listen first. Events that race a delayed snapshot take precedence,
	// including terminal events whose rows have already auto-dismissed.
	let seen: Set<string> | undefined;
	const ready = events.connectorProgress.listen(({ payload }) => {
		if (disposed) return;
		seen?.add(payload.key);
		project(payload);
	});
	const off = toSafeDisposer(ready);
	async function restore() {
		if (!getVaultPath()) {
			seen = undefined;
			return;
		}
		const observed = new Set<string>();
		seen = observed;
		try {
			await ready;
			if (disposed || seen !== observed) return;
			const status = await connectorGetStatus();
			if (disposed || seen !== observed) return;
			for (const event of status.activeAttachments ?? []) {
				if (!observed.has(event.key)) project(event);
			}
		} catch (error) {
			logger.warn("Connector status unavailable", { error: String(error) });
		} finally {
			if (seen === observed) seen = undefined;
		}
	}
	const unsubscribe = vaultStore.subscribe((next, previous) => {
		if (next.vaultPath === previous.vaultPath) return;
		clearRows();
		void restore();
	});
	void restore();
	return () => {
		disposed = true;
		unsubscribe();
		off();
		clearRows();
	};
}
