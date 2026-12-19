/**
 * Vault review store: tracks pending unreviewed file changes (`M`/`A`/`D`),
 * recently confirmed history, revert/accept actions with Undo support, and
 * cross-surface navigation into the right-sidebar Diff viewer.
 */

import { createStore } from "zustand/vanilla";
import { commands, events } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { basenameOf, matchesVault, normalizePath } from "@/lib/core/path";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError, notifyUndo } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import {
	listenEventSafe,
	listenWindowEventSafe,
} from "@/lib/platform/tauri-events";
import { openOrActivateSidebarTarget } from "@/lib/shell/sidebar-tabs";
import { writeVaultFile } from "@/lib/vault";
import { joinVaultPath } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { getVaultPath, refreshTree } from "@/lib/vault/store";
import { applyDiskChange } from "@/lib/workspace/persistence";
import {
	type ConfirmedReviewChange,
	type ReviewChangeStatus,
	type ReviewFileChange,
	type ReviewSummary,
	vaultReviewAccept,
	vaultReviewGetDiff,
	vaultReviewInit,
	vaultReviewList,
	vaultReviewSetBaseline,
} from "./api";

export type SidebarDiffRequest = {
	relPath: string;
	status?: ReviewChangeStatus | null;
	beforeSnapshotId?: string | null;
	afterSnapshotId?: string | null;
	/** Prefer switching the right-sidebar aside to the Changes list. */
	focusChangesTab?: boolean;
	nonce: number;
};

type ReviewStoreState = {
	vaultPath: string | null;
	pending: ReviewFileChange[];
	confirmed: ConfirmedReviewChange[];
	loading: boolean;
	revision: number;
	pendingDiffRequest: SidebarDiffRequest | null;
};

const initialState: ReviewStoreState = {
	vaultPath: null,
	pending: [],
	confirmed: [],
	loading: false,
	revision: 0,
	pendingDiffRequest: null,
};

export const reviewStore = createStore<ReviewStoreState>(() => initialState);

let diffRequestNonce = 0;
let stopReviewListeners: (() => void) | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

function applySummary(vaultPath: string, summary: ReviewSummary): void {
	if (getVaultPath() !== vaultPath) return;
	reviewStore.setState((state) => ({
		vaultPath,
		pending: summary.pending,
		confirmed: summary.confirmed,
		loading: false,
		revision: state.revision + 1,
	}));
}

function scheduleReviewRefresh(vaultPath: string, delayMs = 350): void {
	if (refreshTimer) clearTimeout(refreshTimer);
	refreshTimer = setTimeout(() => {
		refreshTimer = null;
		if (getVaultPath() === vaultPath) {
			void refreshVaultReview(vaultPath);
		}
	}, delayMs);
}

/** Bind Tauri event listeners once per window to keep pending counts live. */
export function ensureReviewListeners(): () => void {
	if (!isTauri()) return () => undefined;
	if (!stopReviewListeners) {
		const offReview = listenEventSafe(events.vaultReviewChanged, (payload) => {
			const active = getVaultPath();
			if (!active || !matchesVault(active, payload.vaultPath)) return;
			scheduleReviewRefresh(active, 80);
		});
		const offFile = listenWindowEventSafe(
			events.vaultFileChanged,
			(payload) => {
				const active = getVaultPath();
				if (!active || isRemoteVaultHandle(active)) return;
				if (!matchesVault(active, payload.vaultPath)) return;
				scheduleReviewRefresh(active, 450);
			},
		);
		const dispose = () => {
			if (stopReviewListeners === dispose) stopReviewListeners = null;
			offReview();
			offFile();
		};
		stopReviewListeners = dispose;
		void Promise.all([offReview.ready, offFile.ready]).catch(() => {
			if (stopReviewListeners === dispose) dispose();
		});
	}
	return stopReviewListeners;
}

export function clearReviewVaultState(): void {
	if (refreshTimer) {
		clearTimeout(refreshTimer);
		refreshTimer = null;
	}
	reviewStore.setState({
		...initialState,
	});
}

export async function initVaultReview(vaultPath: string): Promise<void> {
	if (!vaultPath || !isTauri() || isRemoteVaultHandle(vaultPath)) {
		clearReviewVaultState();
		return;
	}
	ensureReviewListeners();
	reviewStore.setState({
		vaultPath,
		loading: true,
	});
	try {
		const summary = await vaultReviewInit(vaultPath);
		if (summary) applySummary(vaultPath, summary);
		else reviewStore.setState({ loading: false });
	} catch {
		if (getVaultPath() === vaultPath) {
			reviewStore.setState({ loading: false });
		}
	}
}

export async function refreshVaultReview(vaultPath?: string): Promise<void> {
	const vault = vaultPath ?? getVaultPath();
	if (!vault || !isTauri() || isRemoteVaultHandle(vault)) return;
	ensureReviewListeners();
	try {
		const summary = await vaultReviewList(vault);
		if (summary) applySummary(vault, summary);
	} catch {
		// Silent on background refresh; user-triggered actions notify.
	}
}

export async function acceptReviewFile(
	vaultPath: string,
	relPath: string,
): Promise<boolean> {
	try {
		const summary = await vaultReviewAccept(vaultPath, [relPath], false);
		if (!summary) return false;
		applySummary(vaultPath, summary);
		return true;
	} catch (error) {
		notifyError(errorText(error));
		return false;
	}
}

export async function acceptAllReviewFiles(
	vaultPath: string,
): Promise<boolean> {
	try {
		const summary = await vaultReviewAccept(vaultPath, [], true);
		if (!summary) return false;
		applySummary(vaultPath, summary);
		return true;
	} catch (error) {
		notifyError(errorText(error));
		return false;
	}
}

export async function acceptReviewHunk(
	vaultPath: string,
	relPath: string,
	nextBaselineText: string,
): Promise<boolean> {
	try {
		const summary = await vaultReviewSetBaseline(
			vaultPath,
			relPath,
			nextBaselineText,
		);
		if (!summary) return false;
		applySummary(vaultPath, summary);
		return true;
	} catch (error) {
		notifyError(errorText(error));
		return false;
	}
}

/**
 * Safely revert a pending file to its baseline content (or trash if newly added),
 * reload open editors via `applyDiskChange`, refresh the file tree when needed,
 * and offer an Undo toast to re-apply the discarded text.
 */
export async function revertReviewFile(
	vaultPath: string,
	relPath: string,
): Promise<boolean> {
	try {
		const diff = await vaultReviewGetDiff(vaultPath, relPath);
		if (!diff) return false;
		const absPath = joinVaultPath(vaultPath, diff.relPath);
		const name = basenameOf(diff.relPath);

		if (diff.status === "added") {
			const discardedText = diff.afterText;
			await callCommand(
				() => commands.pathTrash({ vaultPath, rels: [diff.relPath] }),
				{
					fallback: "Failed to revert added file",
				},
			);
			await refreshTree(vaultPath);
			await refreshVaultReview(vaultPath);
			notifyUndo(i18n.t("app:reviewDiff.revertedFile", { name }), {
				actionLabel: i18n.t("app:reviewDiff.undo"),
				onAction: () => {
					void (async () => {
						try {
							await writeVaultFile(absPath, discardedText);
							await refreshTree(vaultPath);
							await refreshVaultReview(vaultPath);
						} catch (error) {
							notifyError(errorText(error));
						}
					})();
				},
			});
			return true;
		}

		const discardedText = diff.afterText;
		const wasDeleted = diff.status === "deleted";
		await writeVaultFile(absPath, diff.beforeText);
		await applyDiskChange(absPath);
		if (wasDeleted) await refreshTree(vaultPath);
		await refreshVaultReview(vaultPath);

		notifyUndo(i18n.t("app:reviewDiff.revertedFile", { name }), {
			actionLabel: i18n.t("app:reviewDiff.undo"),
			onAction: () => {
				void (async () => {
					try {
						if (wasDeleted) {
							await callCommand(
								() => commands.pathTrash({ vaultPath, rels: [diff.relPath] }),
								{
									fallback: "Failed to restore deletion",
								},
							);
							await refreshTree(vaultPath);
						} else {
							await writeVaultFile(absPath, discardedText);
							await applyDiskChange(absPath);
						}
						await refreshVaultReview(vaultPath);
					} catch (error) {
						notifyError(errorText(error));
					}
				})();
			},
		});
		return true;
	} catch (error) {
		notifyError(errorText(error));
		return false;
	}
}

/**
 * Safely revert one hunk by writing `nextDiskContent` to disk, reloading open
 * editors, and offering Undo back to `previousDiskContent`.
 */
export async function revertReviewHunk(
	vaultPath: string,
	relPath: string,
	previousDiskContent: string,
	nextDiskContent: string,
): Promise<boolean> {
	try {
		const absPath = joinVaultPath(vaultPath, relPath);
		const name = basenameOf(relPath);
		await writeVaultFile(absPath, nextDiskContent);
		await applyDiskChange(absPath);
		await refreshVaultReview(vaultPath);

		notifyUndo(i18n.t("app:reviewDiff.revertedHunk", { name }), {
			actionLabel: i18n.t("app:reviewDiff.undo"),
			onAction: () => {
				void (async () => {
					try {
						await writeVaultFile(absPath, previousDiskContent);
						await applyDiskChange(absPath);
						await refreshVaultReview(vaultPath);
					} catch (error) {
						notifyError(errorText(error));
					}
				})();
			},
		});
		return true;
	} catch (error) {
		notifyError(errorText(error));
		return false;
	}
}

/**
 * Open or expand the right sidebar, activate the `files` panel, and request
 * that `relPath` open directly in Diff view (highlighted in Changes).
 */
export function openFileInSidebarDiff(
	relPath: string,
	opts?: {
		status?: ReviewChangeStatus | null;
		beforeSnapshotId?: string | null;
		afterSnapshotId?: string | null;
		focusChangesTab?: boolean;
	},
): void {
	const nonce = ++diffRequestNonce;
	reviewStore.setState({
		pendingDiffRequest: {
			relPath,
			status: opts?.status ?? null,
			beforeSnapshotId: opts?.beforeSnapshotId ?? null,
			afterSnapshotId: opts?.afterSnapshotId ?? null,
			focusChangesTab: opts?.focusChangesTab ?? true,
			nonce,
		},
	});
	void openOrActivateSidebarTarget({ kind: "files" });
}

export function clearPendingDiffRequest(nonce: number): void {
	if (reviewStore.getState().pendingDiffRequest?.nonce === nonce) {
		reviewStore.setState({ pendingDiffRequest: null });
	}
}

/** Map of normalized absolute path -> change status for FileTree markers. */
export function pendingStatusByAbsPath(
	vaultPath: string | null,
	pending: readonly ReviewFileChange[],
): Map<string, ReviewChangeStatus> {
	const map = new Map<string, ReviewChangeStatus>();
	if (!vaultPath) return map;
	for (const item of pending) {
		map.set(normalizePath(joinVaultPath(vaultPath, item.relPath)), item.status);
	}
	return map;
}
