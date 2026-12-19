/**
 * Central registry of Web Storage keys (localStorage / sessionStorage) and
 * transparent one-time migration from legacy key names.
 */

import type { StorageLike } from "./storage";

export const STORAGE_KEYS = {
	sessionMetaPrefix: "agentero.agent-session-meta.v2:",
	/** Per-window vault binding (sessionStorage — isolated across ⌘N windows). */
	sessionVault: "agentero-session-vault-path",
	/** Last opened local vault for "restore last vault" on the primary window (localStorage). */
	lastVault: "agentero-vault-path",
	/** MRU local vault list for the welcome screen (localStorage). */
	recentVaults: "agentero-recent-vaults",
	/** Remembered Zotero migration dialog options (localStorage). */
	zoteroMigrateOpts: "agentero.v1.zotero.opts",
	/** Remembered Zotero sync dialog options (localStorage). */
	zoteroSyncOpts: "agentero.v1.zotero.sync.opts",
} as const;

export const LEGACY_STORAGE_KEYS = {
	sessionMeta: "agentero.agent-session-meta.v1",
	/** Pre-separation sessionStorage key that collided with `lastVault`. */
	sessionVault: "agentero-vault-path",
	/** Pre-rename Zotero migration options key. */
	zoteroMigrateOpts: "motif.zotero.opts",
	/** Pre-rename Zotero sync options key. */
	zoteroSyncOpts: "motif.zotero.sync.opts",
} as const;

function defaultLocalStorage(): StorageLike | null {
	try {
		if (typeof localStorage === "undefined") return null;
		return localStorage;
	} catch {
		return null;
	}
}

/**
 * Read `newKey` from storage; if absent, fall back to `legacyKey`, copy its
 * value to `newKey`, and remove `legacyKey` best-effort.
 */
export function readMigratedStorageItem(
	newKey: string,
	legacyKey: string,
	storage: StorageLike | null | undefined = defaultLocalStorage(),
): string | null {
	if (!storage) return null;
	try {
		const current = storage.getItem(newKey);
		if (current != null && current !== "") return current;
		const legacy = storage.getItem(legacyKey);
		if (legacy == null || legacy === "") return null;
		try {
			storage.setItem(newKey, legacy);
			storage.removeItem(legacyKey);
		} catch {
			// quota / private mode: still return the legacy value for this session
		}
		return legacy;
	} catch {
		return null;
	}
}

/**
 * Read and JSON-parse `newKey`, transparently migrating from `legacyKey` on
 * first read. Returns `fallback` when missing, corrupt, or unavailable.
 */
export function readMigratedJsonStorage<T>(
	newKey: string,
	legacyKey: string,
	fallback: T,
	storage: StorageLike | null | undefined = defaultLocalStorage(),
): T {
	const raw = readMigratedStorageItem(newKey, legacyKey, storage);
	if (raw == null) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}
