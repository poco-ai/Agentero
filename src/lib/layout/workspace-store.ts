/**
 * Per-vault workspace layout snapshot cache and Host/Web persistence.
 *
 * Each vault owns a single snapshot holding `{ mainDock, sidebarDock, treeExpanded }`.
 * Only the primary (`main`, non-fresh) window reads or persists durable per-vault
 * workspace state, eliminating orphaned `agentero-<uuid>` secondary-window keys.
 */

import { commands, type Json } from "@/generated/bindings";
import { migrateLegacyWorkspaceLayout } from "@/lib/layout/migrate";
import {
	LAYOUT_SCHEMA_VERSION,
	normalizeTreeExpanded,
	normalizeVaultKey,
	type WorkspaceLayoutPatch,
	type WorkspaceLayoutSnapshot,
} from "@/lib/layout/schema";
import { callCommand } from "@/lib/platform/ipc";
import { perfActive } from "@/lib/platform/perf";
import {
	readJsonStorage,
	type StorageLike,
	writeJsonStorage,
} from "@/lib/platform/storage";
import { isTauri } from "@/lib/platform/tauri";

const WORKSPACE_WEB_PREFIX = "agentero.layout.workspace.v2::";

const cache = new Map<string, WorkspaceLayoutSnapshot>();
const unreadableVaults = new Set<string>();
const vaultWriteQueues = new Map<string, Promise<void>>();

function webStorage(): StorageLike | null {
	try {
		if (typeof localStorage === "undefined") return null;
		return localStorage;
	} catch {
		return null;
	}
}

function webWorkspaceKey(vaultKey: string): string {
	return `${WORKSPACE_WEB_PREFIX}${encodeURIComponent(vaultKey)}`;
}

function canPersistWindow(opts?: { label?: string; fresh?: boolean }): boolean {
	const label = opts?.label ?? "main";
	return label === "main" && opts?.fresh !== true;
}

function normalizeSnapshot(
	vaultKey: string,
	raw: unknown,
): WorkspaceLayoutSnapshot | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	return {
		version: LAYOUT_SCHEMA_VERSION,
		vaultPath:
			typeof rec.vaultPath === "string" && rec.vaultPath.trim()
				? rec.vaultPath
				: vaultKey,
		updatedAt:
			typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt)
				? rec.updatedAt
				: Date.now(),
		mainDock:
			rec.mainDock !== undefined
				? ((rec.mainDock ?? null) as Json | null)
				: null,
		sidebarDock:
			rec.sidebarDock !== undefined
				? ((rec.sidebarDock ?? null) as Json | null)
				: null,
		treeExpanded: Array.isArray(rec.treeExpanded)
			? normalizeTreeExpanded(
					rec.treeExpanded.filter((x): x is string => typeof x === "string"),
				)
			: [],
	};
}

function applyWorkspacePatchToSnapshot(
	vaultKey: string,
	current: WorkspaceLayoutSnapshot | null,
	patch: WorkspaceLayoutPatch,
): WorkspaceLayoutSnapshot {
	const base: WorkspaceLayoutSnapshot = current ?? {
		version: LAYOUT_SCHEMA_VERSION,
		vaultPath: vaultKey,
		updatedAt: 0,
		mainDock: null,
		sidebarDock: null,
		treeExpanded: [],
	};
	return {
		version: LAYOUT_SCHEMA_VERSION,
		vaultPath: vaultKey,
		updatedAt: Date.now(),
		mainDock: patch.clearMainDock
			? null
			: patch.mainDock !== undefined
				? (patch.mainDock ?? null)
				: base.mainDock,
		sidebarDock: patch.clearSidebarDock
			? null
			: patch.sidebarDock !== undefined
				? (patch.sidebarDock ?? null)
				: base.sidebarDock,
		treeExpanded:
			patch.treeExpanded !== undefined
				? normalizeTreeExpanded(patch.treeExpanded)
				: base.treeExpanded,
	};
}

function enqueueVaultWrite(vaultKey: string, work: () => Promise<void>): void {
	const prev = vaultWriteQueues.get(vaultKey) ?? Promise.resolve();
	const next = prev
		.then(work)
		.catch(() => {
			// Best-effort persistence; never crash UI flows.
		})
		.finally(() => {
			if (vaultWriteQueues.get(vaultKey) === next) {
				vaultWriteQueues.delete(vaultKey);
			}
		});
	vaultWriteQueues.set(vaultKey, next);
}

/**
 * Load a vault's workspace snapshot into the synchronous cache (called on boot
 * and inside `activateVault` before replacing the workspace). Runs legacy
 * one-shot migration when no v2 snapshot exists yet.
 */
export async function preloadWorkspaceLayout(
	vaultPath: string,
	opts?: {
		label?: string;
		fresh?: boolean;
		storage?: StorageLike | null;
		isCurrent?: () => boolean;
	},
): Promise<WorkspaceLayoutSnapshot | null> {
	const vaultKey = normalizeVaultKey(vaultPath);
	if (!vaultKey || !canPersistWindow(opts)) return null;

	try {
		if (isTauri()) {
			const res = await callCommand(
				() => commands.layoutWorkspaceGet(vaultPath),
				{
					fallback: "layout_workspace_get failed",
				},
			);
			if (opts?.isCurrent && !opts.isCurrent()) return null;
			if (res.unreadable) {
				unreadableVaults.add(vaultKey);
				cache.delete(vaultKey);
				return null;
			}
			unreadableVaults.delete(vaultKey);
			let snapshot = normalizeSnapshot(vaultKey, res.snapshot);
			if (!res.existed) {
				const migrated = migrateLegacyWorkspaceLayout(vaultPath, opts?.storage);
				if (migrated) {
					snapshot = applyWorkspacePatchToSnapshot(
						vaultKey,
						snapshot,
						migrated,
					);
					if (!perfActive()) {
						enqueueVaultWrite(vaultKey, async () => {
							await callCommand(
								() =>
									commands.layoutWorkspacePatch(vaultPath, {
										mainDock: migrated.mainDock ?? null,
										clearMainDock: false,
										sidebarDock: migrated.sidebarDock ?? null,
										clearSidebarDock: false,
										treeExpanded: migrated.treeExpanded ?? null,
									}),
								{ fallback: "layout_workspace_patch failed" },
							);
						});
					}
				}
			}
			if (snapshot) cache.set(vaultKey, snapshot);
			else cache.delete(vaultKey);
			return snapshot;
		}

		// Non-Tauri Web / test path.
		const targetStorage =
			opts?.storage === undefined ? webStorage() : opts.storage;
		const key = webWorkspaceKey(vaultKey);
		const raw = readJsonStorage<unknown>(key, null, targetStorage);
		let snapshot = normalizeSnapshot(vaultKey, raw);
		if (!snapshot) {
			const migrated = migrateLegacyWorkspaceLayout(vaultPath, targetStorage);
			if (migrated) {
				snapshot = applyWorkspacePatchToSnapshot(vaultKey, null, migrated);
				if (!perfActive()) writeJsonStorage(key, snapshot, targetStorage);
			}
		}
		if (snapshot) cache.set(vaultKey, snapshot);
		else cache.delete(vaultKey);
		unreadableVaults.delete(vaultKey);
		return snapshot;
	} catch (error) {
		// Startup can use defaults. An explicit switch still has a live workspace.
		if (opts?.isCurrent?.()) throw error;
		return null;
	}
}

/** Synchronously read cached workspace snapshot (or read Web storage when not in Tauri). */
export function getCachedWorkspaceLayout(
	vaultPath: string,
	opts?: {
		label?: string;
		fresh?: boolean;
		storage?: StorageLike | null;
		skipLegacy?: boolean;
	},
): WorkspaceLayoutSnapshot | null {
	const vaultKey = normalizeVaultKey(vaultPath);
	if (!vaultKey || !canPersistWindow(opts)) return null;
	if (!isTauri() || opts?.storage !== undefined) {
		const targetStorage =
			opts?.storage === undefined ? webStorage() : opts.storage;
		const raw = readJsonStorage<unknown>(
			webWorkspaceKey(vaultKey),
			null,
			targetStorage,
		);
		const snap = normalizeSnapshot(vaultKey, raw);
		if (snap) {
			cache.set(vaultKey, snap);
			return snap;
		}
		if (!opts?.skipLegacy) {
			const migrated = migrateLegacyWorkspaceLayout(vaultPath, targetStorage);
			if (migrated) {
				const built = applyWorkspacePatchToSnapshot(vaultKey, null, migrated);
				cache.set(vaultKey, built);
				return built;
			}
		}
		cache.delete(vaultKey);
		return null;
	}
	return cache.get(vaultKey) ?? null;
}

export function isWorkspaceLayoutUnreadable(vaultPath: string): boolean {
	const vaultKey = normalizeVaultKey(vaultPath);
	return vaultKey ? unreadableVaults.has(vaultKey) : false;
}

export function markWorkspaceLayoutUnreadable(
	vaultPath: string,
	unreadable: boolean,
): void {
	const vaultKey = normalizeVaultKey(vaultPath);
	if (!vaultKey) return;
	if (unreadable) unreadableVaults.add(vaultKey);
	else unreadableVaults.delete(vaultKey);
}

/**
 * Update the cached snapshot for `vaultPath` and persist the field-level patch.
 * No-ops in perf mode, secondary windows (`⌘N`), or `fresh` windows.
 */
export function patchWorkspaceLayout(
	vaultPath: string,
	patch: WorkspaceLayoutPatch,
	opts?: { label?: string; fresh?: boolean; storage?: StorageLike | null },
): void {
	if (perfActive() || !canPersistWindow(opts)) return;
	const vaultKey = normalizeVaultKey(vaultPath);
	if (!vaultKey) return;

	const current =
		cache.get(vaultKey) ?? getCachedWorkspaceLayout(vaultPath, opts);
	const next = applyWorkspacePatchToSnapshot(vaultKey, current, patch);
	cache.set(vaultKey, next);
	if (patch.mainDock && !patch.clearMainDock) {
		unreadableVaults.delete(vaultKey);
	}

	if (isTauri() && opts?.storage === undefined) {
		enqueueVaultWrite(vaultKey, async () => {
			await callCommand(
				() =>
					commands.layoutWorkspacePatch(vaultPath, {
						...(patch.mainDock !== undefined
							? { mainDock: patch.mainDock }
							: {}),
						clearMainDock: Boolean(patch.clearMainDock),
						...(patch.sidebarDock !== undefined
							? { sidebarDock: patch.sidebarDock }
							: {}),
						clearSidebarDock: Boolean(patch.clearSidebarDock),
						...(patch.treeExpanded !== undefined
							? { treeExpanded: next.treeExpanded }
							: {}),
					}),
				{ fallback: "layout_workspace_patch failed" },
			);
		});
		return;
	}

	const targetStorage =
		opts?.storage === undefined ? webStorage() : opts.storage;
	writeJsonStorage(webWorkspaceKey(vaultKey), next, targetStorage);
}

export function resetWorkspaceLayoutCacheForTests(): void {
	cache.clear();
	unreadableVaults.clear();
	vaultWriteQueues.clear();
}
