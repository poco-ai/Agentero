/**
 * Vault cloud sync → background-tasks HUD projection.
 *
 * The Host broadcasts `sync:state` / `sync:progress` for every vault sync
 * pass (manual `sync_now` and the auto-sync scheduler both run through
 * `perform_sync`), but only the settings pane listened to them. This module
 * mirrors those events into the task HUD store as one `vaultSync` row for
 * the open vault, so the corner ring follows sync like it already follows
 * downloads and parsing.
 *
 * Sync exposes no cancellation channel, so the row is non-cancellable: the
 * panel hides its cancel button for it (see NON_CANCELLABLE_KINDS there).
 * Sync events are live-only; a window that opens mid-pass bootstraps from
 * `sync_get_status` (`running`) the way the JobCenter projection re-reads
 * `job_list`.
 */

import i18n from "@/i18n";
import {
	completeBackgroundTask,
	failBackgroundTask,
	getBackgroundTasksSnapshot,
	removeBackgroundTask,
	startBackgroundTask,
	updateBackgroundTask,
} from "@/lib/core/background-tasks";
import {
	events,
	type SyncProgressEvent,
	type SyncStateEvent_Deserialize,
} from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { logger } from "@/lib/core/logger";
import { displayPath, normalizePath } from "@/lib/core/path";
import { isWindows } from "@/lib/core/tauri";
import { listenEventSafe } from "@/lib/core/tauri-events";
import { isSyncProgressPhase, syncGetStatus } from "@/lib/sync/api";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { getVaultPath, vaultStore } from "@/lib/vault/store";

/** Stable HUD row id for one vault's sync passes. */
function syncTaskId(vaultPath: string): string {
	return `vault-sync:${vaultKey(vaultPath)}`;
}

/**
 * Path key for vault matching: forward slashes, no trailing separator,
 * Windows extended prefixes stripped, case-folded only on Windows. Sync
 * events carry the vault string of whoever started the pass (frontend
 * string or a Host config key), which need not equal the open vault
 * verbatim.
 */
function vaultKey(path: string): string {
	const normalized = normalizePath(displayPath(path));
	return isWindows() ? normalized.toLowerCase() : normalized;
}

function matchesActiveVault(vaultPath: string): boolean {
	const active = getVaultPath();
	if (!active || isRemoteVaultHandle(active)) return false;
	return vaultKey(vaultPath) === vaultKey(active);
}

function syncRowTitle(): string {
	return i18n.t("app:tasks.vaultSync");
}

/**
 * Overall row progress for one sync pass. Phases are sequential
 * (scan → pull → download → upload → finalize), but backends emit subsets
 * (git: scan / pull / finalize; WebDAV journal: pull / scan / upload), so
 * every phase carries a floor and the transfer phases fill their own share.
 * The store's monotonic clamp keeps out-of-order floors from moving the
 * bar backwards.
 */
export function syncPhaseProgress(
	phase: string,
	current: number,
	total: number,
): number | null {
	if (phase === "scan") return 2;
	if (phase === "pull") return 5;
	if (phase === "download") {
		return total > 0 ? 5 + (65 * Math.min(current, total)) / total : 5;
	}
	if (phase === "upload") {
		return total > 0 ? 70 + (25 * Math.min(current, total)) / total : 70;
	}
	if (phase === "finalize") return 95;
	return null;
}

/** Phase status line reusing the settings pane's sync phase copy. */
function syncPhaseDetail(
	phase: string,
	current: number,
	total: number,
): string | undefined {
	if (!isSyncProgressPhase(phase)) return undefined;
	return i18n.t(`settings:sync.phase.${phase}`, { current, total });
}

function onSyncState(payload: SyncStateEvent_Deserialize): void {
	if (!matchesActiveVault(payload.vaultPath)) return;
	const id = syncTaskId(payload.vaultPath);
	switch (payload.status) {
		case "syncing":
			startBackgroundTask({
				id,
				kind: "vaultSync",
				title: syncRowTitle(),
			});
			return;
		case "idle": {
			const row = getBackgroundTasksSnapshot().tasks.find((t) => t.id === id);
			if (row && row.status === "running") {
				completeBackgroundTask(id, i18n.t("app:tasks.syncComplete"));
			}
			return;
		}
		case "error": {
			const row = getBackgroundTasksSnapshot().tasks.find((t) => t.id === id);
			if (row && row.status === "running") {
				failBackgroundTask(
					id,
					payload.error?.trim() || i18n.t("settings:sync.statusError"),
				);
			}
			return;
		}
	}
}

function onSyncProgress(payload: SyncProgressEvent): void {
	if (!matchesActiveVault(payload.vaultPath)) return;
	const id = syncTaskId(payload.vaultPath);
	const row = getBackgroundTasksSnapshot().tasks.find((t) => t.id === id);
	// Rows settle before their visible window ends; a late progress event
	// must not revive one (same guard as the JobCenter projection).
	if (row?.status !== "running") return;
	const detail = syncPhaseDetail(payload.phase, payload.current, payload.total);
	updateBackgroundTask(id, {
		...(detail === undefined ? {} : { detail }),
		progress: syncPhaseProgress(payload.phase, payload.current, payload.total),
	});
}

/**
 * The window opened (or reloaded) mid-pass and missed the `syncing` event:
 * create the row from the Host's running lease. Not-configured vaults and
 * remote handles surface as command errors here; both stay silent.
 */
async function bootstrapRunningSync(vaultPath: string | null): Promise<void> {
	if (!vaultPath || isRemoteVaultHandle(vaultPath)) return;
	try {
		const status = await syncGetStatus(vaultPath);
		// The vault may have switched while the call was in flight.
		if (!matchesActiveVault(vaultPath)) return;
		if (status.running) {
			startBackgroundTask({
				id: syncTaskId(vaultPath),
				kind: "vaultSync",
				title: syncRowTitle(),
			});
		}
	} catch (error) {
		logger.warn("sync task projection bootstrap failed", {
			vaultPath,
			error: errorText(error),
		});
	}
}

/**
 * Drop running sync rows of other vaults: their passes keep going in the
 * Host, but this HUD is scoped to the open vault and its event filter would
 * leave the rows frozen mid-progress.
 */
function dropForeignSyncRows(activePath: string | null): void {
	const activeId =
		activePath && !isRemoteVaultHandle(activePath)
			? syncTaskId(activePath)
			: null;
	for (const task of getBackgroundTasksSnapshot().tasks) {
		if (task.kind !== "vaultSync") continue;
		if (activeId && task.id === activeId) continue;
		if (task.status === "queued" || task.status === "running") {
			removeBackgroundTask(task.id);
		}
	}
}

let projectionActive = false;

/**
 * Start the sync → HUD projection for this window. Caller owns the
 * disposer; safe to call before subscriptions resolve (StrictMode).
 */
export function startSyncTaskProjection(): () => void {
	if (projectionActive) return () => undefined;
	projectionActive = true;
	const offs = [
		listenEventSafe(events.syncState, onSyncState),
		listenEventSafe(events.syncProgress, onSyncProgress),
		vaultStore.subscribe((state, previous) => {
			if (state.vaultPath !== previous.vaultPath) {
				dropForeignSyncRows(state.vaultPath);
				void bootstrapRunningSync(state.vaultPath);
			}
		}),
	];
	void bootstrapRunningSync(getVaultPath());
	return () => {
		projectionActive = false;
		for (const off of offs) off();
	};
}
