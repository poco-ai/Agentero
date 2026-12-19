/**
 * Persisted pin preferences for the right-sidebar launcher shortcuts.
 * Stored in `localStorage` with canonical ordering and safe fallback on
 * missing, unknown, or corrupted values.
 */

import { createStore } from "zustand/vanilla";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

export const SIDEBAR_LAUNCHER_ITEM_IDS = [
	"agent",
	"notes",
	"files",
	"graph",
	"browser",
	"terminal",
] as const;

export type SidebarLauncherItemId = (typeof SIDEBAR_LAUNCHER_ITEM_IDS)[number];

/** Default pinned shortcuts exclude Terminal and Graph. */
export const DEFAULT_PINNED_LAUNCHER_ITEMS: readonly SidebarLauncherItemId[] = [
	"agent",
	"notes",
	"files",
	"browser",
];

export const SIDEBAR_LAUNCHER_PINS_STORAGE_KEY =
	STORAGE_KEYS.sidebarLauncherPins;

const VALID_ITEM_ID_SET = new Set<string>(SIDEBAR_LAUNCHER_ITEM_IDS);

export function isSidebarLauncherItemId(
	value: unknown,
): value is SidebarLauncherItemId {
	return typeof value === "string" && VALID_ITEM_ID_SET.has(value);
}

/** Deduplicate and sort launcher item IDs into canonical display order. */
export function normalizePinnedLauncherItems(
	items: readonly SidebarLauncherItemId[],
): SidebarLauncherItemId[] {
	const set = new Set(items);
	return SIDEBAR_LAUNCHER_ITEM_IDS.filter((id) => set.has(id));
}

function sameLauncherItems(
	a: readonly SidebarLauncherItemId[],
	b: readonly SidebarLauncherItemId[],
): boolean {
	return a.length === b.length && a.every((id, index) => id === b[index]);
}

function defaultStorage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

/**
 * Parse a persisted JSON payload into canonical launcher item IDs.
 * Empty arrays are preserved (user unpinned every shortcut). Non-arrays,
 * invalid JSON, non-string elements, or non-empty arrays with no known IDs
 * fall back to `DEFAULT_PINNED_LAUNCHER_ITEMS`.
 */
export function parsePinnedLauncherItems(
	raw: string | null,
): SidebarLauncherItemId[] {
	if (raw === null) return [...DEFAULT_PINNED_LAUNCHER_ITEMS];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [...DEFAULT_PINNED_LAUNCHER_ITEMS];
		if (parsed.length === 0) return [];
		if (parsed.some((entry) => typeof entry !== "string")) {
			return [...DEFAULT_PINNED_LAUNCHER_ITEMS];
		}
		const valid = new Set<SidebarLauncherItemId>();
		for (const entry of parsed) {
			if (isSidebarLauncherItemId(entry)) valid.add(entry);
		}
		if (valid.size === 0) return [...DEFAULT_PINNED_LAUNCHER_ITEMS];
		return SIDEBAR_LAUNCHER_ITEM_IDS.filter((id) => valid.has(id));
	} catch {
		return [...DEFAULT_PINNED_LAUNCHER_ITEMS];
	}
}

export function readPinnedLauncherItems(
	storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): SidebarLauncherItemId[] {
	if (!storage) return [...DEFAULT_PINNED_LAUNCHER_ITEMS];
	try {
		return parsePinnedLauncherItems(
			storage.getItem(SIDEBAR_LAUNCHER_PINS_STORAGE_KEY),
		);
	} catch {
		return [...DEFAULT_PINNED_LAUNCHER_ITEMS];
	}
}

export function writePinnedLauncherItems(
	items: readonly SidebarLauncherItemId[],
	storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): SidebarLauncherItemId[] {
	const normalized = normalizePinnedLauncherItems(items);
	if (storage) {
		try {
			storage.setItem(
				SIDEBAR_LAUNCHER_PINS_STORAGE_KEY,
				JSON.stringify(normalized),
			);
		} catch {
			/* Keep in-memory state usable if storage quota or access fails. */
		}
	}
	return normalized;
}

export function togglePinnedLauncherItem(
	current: readonly SidebarLauncherItemId[],
	id: SidebarLauncherItemId,
	pinned?: boolean,
): SidebarLauncherItemId[] {
	const nextSet = new Set(current);
	const shouldPin = pinned ?? !nextSet.has(id);
	if (shouldPin) nextSet.add(id);
	else nextSet.delete(id);
	return SIDEBAR_LAUNCHER_ITEM_IDS.filter((itemId) => nextSet.has(itemId));
}

type SidebarLauncherPinsState = {
	pinnedIds: SidebarLauncherItemId[];
};

export const sidebarLauncherPinsStore = createStore<SidebarLauncherPinsState>(
	() => ({
		pinnedIds: readPinnedLauncherItems(),
	}),
);

export function setLauncherItemPinned(
	id: SidebarLauncherItemId,
	pinned: boolean,
): SidebarLauncherItemId[] {
	const current = sidebarLauncherPinsStore.getState().pinnedIds;
	const next = togglePinnedLauncherItem(current, id, pinned);
	const written = writePinnedLauncherItems(next);
	if (!sameLauncherItems(current, written)) {
		sidebarLauncherPinsStore.setState({ pinnedIds: written });
	}
	return written;
}

export function toggleLauncherItemPin(
	id: SidebarLauncherItemId,
): SidebarLauncherItemId[] {
	const current = sidebarLauncherPinsStore.getState().pinnedIds;
	return setLauncherItemPinned(id, !current.includes(id));
}

export function reloadPinnedLauncherItems(
	storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): SidebarLauncherItemId[] {
	const next = readPinnedLauncherItems(storage);
	const current = sidebarLauncherPinsStore.getState().pinnedIds;
	if (!sameLauncherItems(current, next)) {
		sidebarLauncherPinsStore.setState({ pinnedIds: next });
	}
	return next;
}

/** Subscribe to cross-window `storage` updates for sidebar launcher pins. */
export function startSidebarLauncherPinsSync(): () => void {
	if (
		typeof window === "undefined" ||
		typeof window.addEventListener !== "function"
	) {
		return () => undefined;
	}
	const onStorage = (event: StorageEvent) => {
		if (event.key === SIDEBAR_LAUNCHER_PINS_STORAGE_KEY || event.key === null) {
			reloadPinnedLauncherItems();
		}
	};
	window.addEventListener("storage", onStorage);
	return () => window.removeEventListener("storage", onStorage);
}
