/**
 * One-shot legacy layout migration and orphaned secondary-window localStorage cleanup.
 * Never throws; returns null when nothing legacy exists to migrate.
 */

import type { Json } from "@/generated/bindings";
import {
	type ChromeLayoutPatch,
	NOTES_SPLIT_DEFAULT_RATIO,
	NOTES_SPLIT_MAX_RATIO,
	NOTES_SPLIT_MIN_RATIO,
	normalizeVaultKey,
	PAPER_INFO_DEFAULT_HEIGHT_PX,
	PAPER_INFO_MAX_STORED_HEIGHT_PX,
	PAPER_INFO_MIN_HEIGHT_PX,
	RIGHT_SIDEBAR_DEFAULT_PX,
	RIGHT_SIDEBAR_MAX_STORED_PX,
	RIGHT_SIDEBAR_MIN_PX,
	SIDEBAR_DEFAULT_PX,
	SIDEBAR_MAX_STORED_PX,
	SIDEBAR_MIN_PX,
	TEX_REVIEW_DEFAULT_PX,
	TEX_REVIEW_MAX_PX,
	TEX_REVIEW_MIN_PX,
	type WorkspaceLayoutPatch,
} from "@/lib/layout/schema";
import {
	readJsonStorage,
	readStorageRaw,
	type StorageLike,
	writeStorageRaw,
} from "@/lib/platform/storage";
import { LEGACY_STORAGE_KEYS } from "@/lib/platform/storage-registry";

const LEGACY_SHELL_LAYOUT_KEY = LEGACY_STORAGE_KEYS.shellLayout;
const LEGACY_PAPER_INFO_HEIGHT_KEY = LEGACY_STORAGE_KEYS.paperInfoHeight;
const LEGACY_NOTES_SPLIT_KEY = LEGACY_STORAGE_KEYS.notesSplitRatio;
const LEGACY_TEX_REVIEW_WIDTH_KEY = LEGACY_STORAGE_KEYS.texReviewWidth;
const LEGACY_OPEN_TABS_KEY = LEGACY_STORAGE_KEYS.openTabs;
const LEGACY_OPEN_TABS_MIGRATED_KEY = LEGACY_STORAGE_KEYS.openTabsMigrated;

function defaultStorage(): StorageLike | null {
	try {
		if (typeof localStorage === "undefined") return null;
		return localStorage;
	} catch {
		return null;
	}
}

function ratioToPx(
	ratio: unknown,
	viewportPx: number,
	min: number,
	max: number,
	fallback: number,
): number | undefined {
	if (typeof ratio !== "number" || !Number.isFinite(ratio)) return undefined;
	if (ratio < 0.02 || ratio > 0.6) return undefined;
	if (!Number.isFinite(viewportPx) || viewportPx <= 0) return fallback;
	return Math.round(Math.min(max, Math.max(min, ratio * viewportPx)));
}

function legacyLeftRatio(rec: Record<string, unknown>): unknown {
	const rawWidths =
		rec.widths && typeof rec.widths === "object"
			? (rec.widths as Record<string, unknown>)
			: {};
	const lastMode = typeof rec.lastMode === "string" ? rec.lastMode : "custom";
	const lastPreset =
		typeof rec.lastPreset === "string" ? rec.lastPreset : undefined;
	const preferred = lastMode === "custom" ? (lastPreset ?? "custom") : lastMode;
	for (const slot of [
		preferred,
		"custom",
		"agent",
		"notes",
		"reading",
	] as const) {
		const entry = rawWidths[slot];
		if (entry && typeof entry === "object") {
			const left = (entry as Record<string, unknown>).left;
			if (typeof left === "number") return left;
		}
	}
	return undefined;
}

function legacyRightRatio(rec: Record<string, unknown>): unknown {
	if (typeof rec.aiWidth === "number") return rec.aiWidth;
	const rawWidths =
		rec.widths && typeof rec.widths === "object"
			? (rec.widths as Record<string, unknown>)
			: {};
	const lastMode = typeof rec.lastMode === "string" ? rec.lastMode : "custom";
	const lastPreset =
		typeof rec.lastPreset === "string" ? rec.lastPreset : undefined;
	const preferred = lastMode === "custom" ? (lastPreset ?? "custom") : lastMode;
	for (const slot of [
		preferred,
		"custom",
		"agent",
		"notes",
		"reading",
	] as const) {
		const entry = rawWidths[slot];
		if (entry && typeof entry === "object") {
			const right = (entry as Record<string, unknown>).right;
			if (typeof right === "number") return right;
		}
	}
	return undefined;
}

/**
 * Read legacy localStorage keys into a single `ChromeLayoutPatch`.
 * Returns `null` when no legacy keys are present.
 */
export function migrateLegacyChromeLayout(
	viewportPx: number,
	storage: StorageLike | null | undefined = defaultStorage(),
): ChromeLayoutPatch | null {
	if (!storage) return null;
	const rawShell = readJsonStorage<unknown>(
		LEGACY_SHELL_LAYOUT_KEY,
		null,
		storage,
	);
	const rawPaperInfoHeight = readJsonStorage<unknown>(
		LEGACY_PAPER_INFO_HEIGHT_KEY,
		null,
		storage,
	);
	const rawNotesSplit = readJsonStorage<unknown>(
		LEGACY_NOTES_SPLIT_KEY,
		null,
		storage,
	);
	const rawTexReview = readJsonStorage<unknown>(
		LEGACY_TEX_REVIEW_WIDTH_KEY,
		null,
		storage,
	);

	if (
		rawShell == null &&
		rawPaperInfoHeight == null &&
		rawNotesSplit == null &&
		rawTexReview == null
	) {
		return null;
	}

	const patch: ChromeLayoutPatch = {};

	if (rawShell && typeof rawShell === "object" && !Array.isArray(rawShell)) {
		const rec = rawShell as Record<string, unknown>;
		const leftPx = ratioToPx(
			legacyLeftRatio(rec),
			viewportPx,
			SIDEBAR_MIN_PX,
			SIDEBAR_MAX_STORED_PX,
			SIDEBAR_DEFAULT_PX,
		);
		const rightPx = ratioToPx(
			legacyRightRatio(rec),
			viewportPx,
			RIGHT_SIDEBAR_MIN_PX,
			RIGHT_SIDEBAR_MAX_STORED_PX,
			RIGHT_SIDEBAR_DEFAULT_PX,
		);
		const lastMode = rec.lastMode;
		const lastPreset = rec.lastPreset;
		const customRails =
			rec.customRails && typeof rec.customRails === "object"
				? (rec.customRails as Record<string, unknown>)
				: null;

		const readingMaximized = lastMode === "reading";
		const resolvedPreset =
			lastMode === "agent" || lastMode === "notes"
				? lastMode
				: lastMode === "reading" &&
						(lastPreset === "agent" || lastPreset === "notes")
					? lastPreset
					: "none";

		const leftOpen =
			customRails && typeof customRails.leftCollapsed === "boolean"
				? !customRails.leftCollapsed
				: true;

		let rightOpen: boolean;
		if (lastMode === "agent") {
			rightOpen = true;
		} else if (lastMode === "notes") {
			rightOpen = false;
		} else if (lastMode === "reading") {
			rightOpen =
				resolvedPreset === "agent"
					? true
					: resolvedPreset === "notes"
						? false
						: customRails && typeof customRails.rightOpen === "boolean"
							? customRails.rightOpen
							: false;
		} else if (customRails && typeof customRails.rightOpen === "boolean") {
			rightOpen = customRails.rightOpen;
		} else {
			rightOpen = false;
		}

		patch.left = {
			open: leftOpen,
			...(leftPx !== undefined ? { widthPx: leftPx } : {}),
		};
		patch.right = {
			open: rightOpen,
			...(rightPx !== undefined ? { widthPx: rightPx } : {}),
		};
		patch.readingMaximized = readingMaximized;
		patch.activePreset = resolvedPreset;
	}

	const panelsPatch: NonNullable<ChromeLayoutPatch["panels"]> = {};
	let hasPanelPatch = false;

	if (
		typeof rawPaperInfoHeight === "number" &&
		Number.isFinite(rawPaperInfoHeight)
	) {
		panelsPatch.paperInfo = {
			heightPx: Math.round(
				Math.min(
					PAPER_INFO_MAX_STORED_HEIGHT_PX,
					Math.max(
						PAPER_INFO_MIN_HEIGHT_PX,
						rawPaperInfoHeight || PAPER_INFO_DEFAULT_HEIGHT_PX,
					),
				),
			),
		};
		hasPanelPatch = true;
	}

	if (typeof rawNotesSplit === "number" && Number.isFinite(rawNotesSplit)) {
		panelsPatch.notesSplitRatio =
			Math.round(
				Math.min(
					NOTES_SPLIT_MAX_RATIO,
					Math.max(
						NOTES_SPLIT_MIN_RATIO,
						rawNotesSplit || NOTES_SPLIT_DEFAULT_RATIO,
					),
				) * 10_000,
			) / 10_000;
		hasPanelPatch = true;
	}

	if (typeof rawTexReview === "number" && Number.isFinite(rawTexReview)) {
		panelsPatch.texReviewWidthPx = Math.round(
			Math.min(
				TEX_REVIEW_MAX_PX,
				Math.max(TEX_REVIEW_MIN_PX, rawTexReview || TEX_REVIEW_DEFAULT_PX),
			),
		);
		hasPanelPatch = true;
	}

	if (hasPanelPatch) {
		patch.panels = panelsPatch;
	}

	return patch;
}

function legacyOpenTabsKey(vaultPath: string): string {
	return `${LEGACY_OPEN_TABS_KEY}::main::${encodeURIComponent(normalizeVaultKey(vaultPath))}`;
}

function legacySidebarTabsKeys(vaultPath: string): string[] {
	const normalized = normalizeVaultKey(vaultPath);
	const raw = vaultPath.trim();
	return normalized === raw
		? [`${LEGACY_STORAGE_KEYS.sidebarTabs}::main::${raw}`]
		: [
				`${LEGACY_STORAGE_KEYS.sidebarTabs}::main::${raw}`,
				`${LEGACY_STORAGE_KEYS.sidebarTabs}::main::${normalized}`,
			];
}

function readLegacyDockPayload(raw: unknown): Json | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as {
		layout?: unknown;
		tabs?: unknown;
		activeIndex?: unknown;
	};
	if (
		rec.layout &&
		typeof rec.layout === "object" &&
		!Array.isArray(rec.layout)
	) {
		return rec.layout as Json;
	}
	if (Array.isArray(rec.tabs) && rec.tabs.length > 0) {
		return {
			tabs: rec.tabs as Json,
			...(typeof rec.activeIndex === "number"
				? { activeIndex: rec.activeIndex }
				: {}),
		} as Json;
	}
	return null;
}

/**
 * Migrate per-vault workspace and sidebar dock state from legacy `main`-window
 * localStorage keys (stripping legacy `expanded` from sidebar snapshots).
 */
export function migrateLegacyWorkspaceLayout(
	vaultPath: string,
	storage: StorageLike | null | undefined = defaultStorage(),
): WorkspaceLayoutPatch | null {
	if (!storage || !vaultPath.trim()) return null;

	let mainDock: Json | null = null;
	const scopedMain = readJsonStorage<unknown>(
		legacyOpenTabsKey(vaultPath),
		null,
		storage,
	);
	mainDock = readLegacyDockPayload(scopedMain);

	if (!mainDock) {
		const migrated =
			readStorageRaw(LEGACY_OPEN_TABS_MIGRATED_KEY, storage).status !==
			"missing";
		if (!migrated) {
			const legacyGlobal = readJsonStorage<unknown>(
				LEGACY_OPEN_TABS_KEY,
				null,
				storage,
			);
			const candidate = readLegacyDockPayload(legacyGlobal);
			if (candidate) {
				mainDock = candidate;
			}
		}
	}

	let sidebarDock: Json | null = null;
	for (const key of legacySidebarTabsKeys(vaultPath)) {
		const rawSidebar = readJsonStorage<unknown>(key, null, storage);
		if (
			!rawSidebar ||
			typeof rawSidebar !== "object" ||
			Array.isArray(rawSidebar)
		) {
			continue;
		}
		const rec = rawSidebar as Record<string, unknown>;
		if (!Array.isArray(rec.tabs)) continue;
		const stripped: Record<string, Json | undefined> = {
			tabs: rec.tabs as Json,
			activeViewId:
				typeof rec.activeViewId === "string" || rec.activeViewId === null
					? rec.activeViewId
					: null,
			...(typeof rec.lastAgentViewId === "string"
				? { lastAgentViewId: rec.lastAgentViewId }
				: {}),
			...(rec.layout && typeof rec.layout === "object"
				? { layout: rec.layout as Json }
				: {}),
		};
		sidebarDock = stripped as Json;
		break;
	}

	if (!mainDock && !sidebarDock) return null;
	return {
		...(mainDock ? { mainDock } : {}),
		...(sidebarDock ? { sidebarDock } : {}),
	};
}

/**
 * Sweep orphaned secondary-window (`agentero-<uuid>`) layout keys left behind by
 * closed Cmd+N windows to prevent localStorage quota exhaustion.
 */
export function sweepLegacySecondaryWindowKeys(
	storage?:
		| (StorageLike & {
				length?: number;
				key?: (index: number) => string | null;
		  })
		| null,
): number {
	const target =
		storage ??
		(() => {
			try {
				return typeof localStorage !== "undefined" ? localStorage : null;
			} catch {
				return null;
			}
		})();
	if (
		!target ||
		typeof target.length !== "number" ||
		typeof target.key !== "function"
	) {
		return 0;
	}
	const toDelete: string[] = [];
	for (let i = 0; i < target.length; i++) {
		const key = target.key(i);
		if (!key) continue;
		if (
			key.startsWith(`${LEGACY_STORAGE_KEYS.openTabs}::agentero-`) ||
			key.startsWith(`${LEGACY_STORAGE_KEYS.sidebarTabs}::agentero-`)
		) {
			toDelete.push(key);
		}
	}
	for (const key of toDelete) {
		try {
			target.removeItem(key);
		} catch {
			// ignore
		}
	}
	return toDelete.length;
}

// Reading legacy data is side-effect free. Call only after the new snapshot is durable.
export function confirmLegacyWorkspaceMigration(
	storage: StorageLike | null = defaultStorage(),
) {
	if (storage) writeStorageRaw(LEGACY_OPEN_TABS_MIGRATED_KEY, "1", storage);
}
