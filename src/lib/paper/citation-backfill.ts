/**
 * Silent debounced post-import citation-count backfill.
 *
 * Most import flows (Translator Runtime, Zotero migration/sync, BibTeX,
 * browser connector) do not supply citation counts. Newly imported or
 * recognized papers are queued here and backfilled in one quiet batch call
 * (`onlyMissing: true`) without surfacing HUD noise or failure toasts.
 */
import { errorText } from "@/lib/core/error";
import { noteCommittedLibraryList } from "@/lib/lifecycle/refresh-port";
import { refreshPaperCitations } from "@/lib/paper/api";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { getVaultPath } from "@/lib/vault/store";

const DEBOUNCE_MS = 1500;

type PendingVaultBackfill = {
	timer: ReturnType<typeof setTimeout> | null;
	paths: Set<string>;
	allMissing: boolean;
	running: boolean;
	reschedule: boolean;
};

const pendingByVault = new Map<string, PendingVaultBackfill>();

function getOrCreateState(vaultPath: string): PendingVaultBackfill {
	let state = pendingByVault.get(vaultPath);
	if (!state) {
		state = {
			timer: null,
			paths: new Set(),
			allMissing: false,
			running: false,
			reschedule: false,
		};
		pendingByVault.set(vaultPath, state);
	}
	return state;
}

function armTimer(vaultPath: string, state: PendingVaultBackfill): void {
	if (state.running) {
		state.reschedule = true;
		return;
	}
	if (state.timer !== null) clearTimeout(state.timer);
	state.timer = setTimeout(() => {
		state.timer = null;
		void flushVault(vaultPath);
	}, DEBOUNCE_MS);
}

async function flushVault(vaultPath: string): Promise<void> {
	const state = pendingByVault.get(vaultPath);
	if (!state || state.running) return;
	if (!isTauri() || getVaultPath() !== vaultPath) {
		pendingByVault.delete(vaultPath);
		return;
	}

	const allMissing = state.allMissing;
	const paths = allMissing ? [] : [...state.paths];
	state.allMissing = false;
	state.paths.clear();
	state.reschedule = false;

	if (!allMissing && paths.length === 0) {
		pendingByVault.delete(vaultPath);
		return;
	}

	state.running = true;
	try {
		const report = await refreshPaperCitations(vaultPath, paths, {
			onlyMissing: true,
		});
		if (report.updated > 0 && getVaultPath() === vaultPath) {
			noteCommittedLibraryList();
		}
	} catch (error) {
		logger.debug("silent citation backfill failed", {
			vaultPath,
			count: paths.length,
			allMissing,
			error: errorText(error),
		});
	} finally {
		state.running = false;
		if (
			getVaultPath() === vaultPath &&
			(state.reschedule || state.allMissing || state.paths.size > 0)
		) {
			armTimer(vaultPath, state);
		} else if (state.timer === null) {
			pendingByVault.delete(vaultPath);
		}
	}
}

/** Queue one newly imported or recognized paper for silent citation backfill. */
export function scheduleSilentCitationBackfill(
	vaultPath: string | null | undefined,
	relPath: string | null | undefined,
): void {
	if (!vaultPath || !isTauri() || isRemoteVaultHandle(vaultPath)) return;
	const normalized = relPath
		?.trim()
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "");
	if (!normalized) return;
	const state = getOrCreateState(vaultPath);
	if (!state.allMissing) {
		state.paths.add(normalized);
	}
	armTimer(vaultPath, state);
}

/**
 * Queue a vault-wide missing-only citation backfill after bulk imports that do
 * not emit per-paper `paper:imported` events (e.g. Zotero migration, BibTeX).
 */
export function scheduleSilentCitationBackfillAllMissing(
	vaultPath: string | null | undefined,
): void {
	if (!vaultPath || !isTauri() || isRemoteVaultHandle(vaultPath)) return;
	const state = getOrCreateState(vaultPath);
	state.allMissing = true;
	state.paths.clear();
	armTimer(vaultPath, state);
}

/** Cancel any pending silent citation backfill timer when leaving a vault. */
export function cancelSilentCitationBackfill(vaultPath: string): void {
	const state = pendingByVault.get(vaultPath);
	if (!state) return;
	if (state.timer !== null) {
		clearTimeout(state.timer);
		state.timer = null;
	}
	state.paths.clear();
	state.allMissing = false;
	state.reschedule = false;
	if (!state.running) {
		pendingByVault.delete(vaultPath);
	}
}
