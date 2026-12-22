/**
 * Single source of truth for desktop layout bounds, defaults, normalization,
 * and vault path key canonicalization.
 *
 * Layering constraint: imports only `@/lib/core/*` and `@/lib/shell/layout-presets`.
 */

import type { Json } from "@/generated/bindings";

export const LAYOUT_SCHEMA_VERSION = 1;
export const MAX_TREE_EXPANDED_PATHS = 500;

export const SIDEBAR_DEFAULT_PX = 200;
export const SIDEBAR_MIN_PX = 160;
export const SIDEBAR_MAX_STORED_PX = 480;
export const SIDEBAR_MAX_RATIO = 0.3;

export const RIGHT_SIDEBAR_DEFAULT_PX = 320;
export const RIGHT_SIDEBAR_MIN_PX = 260;
export const RIGHT_SIDEBAR_MAX_STORED_PX = 960;
export const RIGHT_SIDEBAR_MAX_RATIO = 0.5;

/** Collapse detection tolerance (collapsedSize is 0; sub-pixel rounding). */
export const RAIL_COLLAPSED_MAX_PX = 1;
/** Minimum expanded px width that counts as a deliberate user width (vs collapse). */
export const RAIL_RECORD_MIN_PX = 80;

export const PAPER_INFO_DEFAULT_HEIGHT_PX = 320;
export const PAPER_INFO_MIN_HEIGHT_PX = 120;
export const PAPER_INFO_MAX_STORED_HEIGHT_PX = 1200;
export const PAPER_INFO_MAX_RATIO = 0.6;

export const NOTES_SPLIT_DEFAULT_RATIO = 0.45;
export const NOTES_SPLIT_MIN_RATIO = 0.15;
export const NOTES_SPLIT_MAX_RATIO = 0.85;

export const TEX_SPLIT_DEFAULT_RATIO = 0.58;
export const TEX_SPLIT_MIN_RATIO = 0.24;
export const TEX_SPLIT_MAX_RATIO = 0.8;

export const TEX_REVIEW_DEFAULT_PX = 384;
export const TEX_REVIEW_MIN_PX = 176;
export const TEX_REVIEW_MAX_PX = 560;

export const SIDEBAR_FILES_TREE_DEFAULT_PX = 240;
export const SIDEBAR_FILES_TREE_MIN_PX = 140;
export const SIDEBAR_FILES_TREE_MAX_PX = 480;

export type RailLimits = {
	minPx: number;
	maxRatio: number;
	maxStoredPx?: number;
};

export const LEFT_RAIL_LIMITS: RailLimits = {
	minPx: SIDEBAR_MIN_PX,
	maxRatio: SIDEBAR_MAX_RATIO,
	maxStoredPx: SIDEBAR_MAX_STORED_PX,
};

export const RIGHT_RAIL_LIMITS: RailLimits = {
	minPx: RIGHT_SIDEBAR_MIN_PX,
	maxRatio: RIGHT_SIDEBAR_MAX_RATIO,
	maxStoredPx: RIGHT_SIDEBAR_MAX_STORED_PX,
};

export type LayoutPresetSlot = "none" | "agent" | "notes";

export type RailLayout = {
	open: boolean;
	widthPx: number;
};

export type PaperInfoPanelLayout = {
	open: boolean;
	heightPx: number;
};

export type SidebarFilesTreeLayout = {
	open: boolean;
	widthPx: number;
};

export type SubPanelLayouts = {
	paperInfo: PaperInfoPanelLayout;
	notesSplitRatio: number;
	texSplitRatio: number;
	texReviewWidthPx: number;
	sidebarFilesTree: SidebarFilesTreeLayout;
};

export type ChromeLayoutState = {
	version: number;
	left: RailLayout;
	right: RailLayout;
	readingMaximized: boolean;
	activePreset: LayoutPresetSlot;
	panels: SubPanelLayouts;
};

export type ChromeLayoutPatch = {
	left?: Partial<RailLayout>;
	right?: Partial<RailLayout>;
	readingMaximized?: boolean;
	activePreset?: LayoutPresetSlot;
	panels?: {
		paperInfo?: Partial<PaperInfoPanelLayout>;
		notesSplitRatio?: number;
		texSplitRatio?: number;
		texReviewWidthPx?: number;
		sidebarFilesTree?: Partial<SidebarFilesTreeLayout>;
	};
};

export type WorkspaceLayoutSnapshot = {
	version: number;
	vaultPath: string;
	updatedAt: number;
	mainDock: Json | null;
	sidebarDock: Json | null;
	treeExpanded: string[];
};

export type WorkspaceLayoutPatch = {
	mainDock?: Json | null;
	clearMainDock?: boolean;
	sidebarDock?: Json | null;
	clearSidebarDock?: boolean;
	treeExpanded?: string[];
};

export function defaultChromeLayout(): ChromeLayoutState {
	return {
		version: LAYOUT_SCHEMA_VERSION,
		left: { open: true, widthPx: SIDEBAR_DEFAULT_PX },
		right: { open: false, widthPx: RIGHT_SIDEBAR_DEFAULT_PX },
		readingMaximized: false,
		activePreset: "none",
		panels: {
			paperInfo: { open: true, heightPx: PAPER_INFO_DEFAULT_HEIGHT_PX },
			notesSplitRatio: NOTES_SPLIT_DEFAULT_RATIO,
			texSplitRatio: TEX_SPLIT_DEFAULT_RATIO,
			texReviewWidthPx: TEX_REVIEW_DEFAULT_PX,
			sidebarFilesTree: {
				open: true,
				widthPx: SIDEBAR_FILES_TREE_DEFAULT_PX,
			},
		},
	};
}

function clampInt(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.round(Math.min(max, Math.max(min, value)));
}

function clampRatio(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.round(Math.min(max, Math.max(min, value)) * 10_000) / 10_000;
}

function normalizePresetSlot(value: unknown): LayoutPresetSlot {
	return value === "agent" || value === "notes" ? value : "none";
}

export function normalizeChromeLayout(raw: unknown): ChromeLayoutState {
	const fallback = defaultChromeLayout();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
	const rec = raw as Record<string, unknown>;
	const rawLeft =
		rec.left && typeof rec.left === "object"
			? (rec.left as Record<string, unknown>)
			: {};
	const rawRight =
		rec.right && typeof rec.right === "object"
			? (rec.right as Record<string, unknown>)
			: {};
	const rawPanels =
		rec.panels && typeof rec.panels === "object"
			? (rec.panels as Record<string, unknown>)
			: {};
	const rawPaperInfo =
		rawPanels.paperInfo && typeof rawPanels.paperInfo === "object"
			? (rawPanels.paperInfo as Record<string, unknown>)
			: {};
	const rawFilesTree =
		rawPanels.sidebarFilesTree && typeof rawPanels.sidebarFilesTree === "object"
			? (rawPanels.sidebarFilesTree as Record<string, unknown>)
			: {};

	return {
		version: LAYOUT_SCHEMA_VERSION,
		left: {
			open:
				typeof rawLeft.open === "boolean" ? rawLeft.open : fallback.left.open,
			widthPx: clampInt(
				rawLeft.widthPx,
				fallback.left.widthPx,
				SIDEBAR_MIN_PX,
				SIDEBAR_MAX_STORED_PX,
			),
		},
		right: {
			open:
				typeof rawRight.open === "boolean"
					? rawRight.open
					: fallback.right.open,
			widthPx: clampInt(
				rawRight.widthPx,
				fallback.right.widthPx,
				RIGHT_SIDEBAR_MIN_PX,
				RIGHT_SIDEBAR_MAX_STORED_PX,
			),
		},
		readingMaximized:
			typeof rec.readingMaximized === "boolean"
				? rec.readingMaximized
				: fallback.readingMaximized,
		activePreset: normalizePresetSlot(rec.activePreset),
		panels: {
			paperInfo: {
				open:
					typeof rawPaperInfo.open === "boolean"
						? rawPaperInfo.open
						: fallback.panels.paperInfo.open,
				heightPx: clampInt(
					rawPaperInfo.heightPx,
					fallback.panels.paperInfo.heightPx,
					PAPER_INFO_MIN_HEIGHT_PX,
					PAPER_INFO_MAX_STORED_HEIGHT_PX,
				),
			},
			notesSplitRatio: clampRatio(
				rawPanels.notesSplitRatio,
				fallback.panels.notesSplitRatio,
				NOTES_SPLIT_MIN_RATIO,
				NOTES_SPLIT_MAX_RATIO,
			),
			texSplitRatio: clampRatio(
				rawPanels.texSplitRatio,
				fallback.panels.texSplitRatio,
				TEX_SPLIT_MIN_RATIO,
				TEX_SPLIT_MAX_RATIO,
			),
			texReviewWidthPx: clampInt(
				rawPanels.texReviewWidthPx,
				fallback.panels.texReviewWidthPx,
				TEX_REVIEW_MIN_PX,
				TEX_REVIEW_MAX_PX,
			),
			sidebarFilesTree: {
				open:
					typeof rawFilesTree.open === "boolean"
						? rawFilesTree.open
						: fallback.panels.sidebarFilesTree.open,
				widthPx: clampInt(
					rawFilesTree.widthPx,
					fallback.panels.sidebarFilesTree.widthPx,
					SIDEBAR_FILES_TREE_MIN_PX,
					SIDEBAR_FILES_TREE_MAX_PX,
				),
			},
		},
	};
}

export function mergeChromePatch(
	base: ChromeLayoutState,
	patch: ChromeLayoutPatch,
): ChromeLayoutState {
	return normalizeChromeLayout({
		version: LAYOUT_SCHEMA_VERSION,
		left: patch.left ? { ...base.left, ...patch.left } : base.left,
		right: patch.right ? { ...base.right, ...patch.right } : base.right,
		readingMaximized:
			patch.readingMaximized !== undefined
				? patch.readingMaximized
				: base.readingMaximized,
		activePreset:
			patch.activePreset !== undefined ? patch.activePreset : base.activePreset,
		panels: patch.panels
			? {
					...base.panels,
					...(patch.panels.notesSplitRatio !== undefined
						? { notesSplitRatio: patch.panels.notesSplitRatio }
						: {}),
					...(patch.panels.texSplitRatio !== undefined
						? { texSplitRatio: patch.panels.texSplitRatio }
						: {}),
					...(patch.panels.texReviewWidthPx !== undefined
						? { texReviewWidthPx: patch.panels.texReviewWidthPx }
						: {}),
					paperInfo: patch.panels.paperInfo
						? { ...base.panels.paperInfo, ...patch.panels.paperInfo }
						: base.panels.paperInfo,
					sidebarFilesTree: patch.panels.sidebarFilesTree
						? {
								...base.panels.sidebarFilesTree,
								...patch.panels.sidebarFilesTree,
							}
						: base.panels.sidebarFilesTree,
				}
			: base.panels,
	});
}

export function chromeLayoutsEqual(
	a: ChromeLayoutState,
	b: ChromeLayoutState,
): boolean {
	return (
		a.version === b.version &&
		a.left.open === b.left.open &&
		a.left.widthPx === b.left.widthPx &&
		a.right.open === b.right.open &&
		a.right.widthPx === b.right.widthPx &&
		a.readingMaximized === b.readingMaximized &&
		a.activePreset === b.activePreset &&
		a.panels.paperInfo.open === b.panels.paperInfo.open &&
		a.panels.paperInfo.heightPx === b.panels.paperInfo.heightPx &&
		a.panels.notesSplitRatio === b.panels.notesSplitRatio &&
		a.panels.texSplitRatio === b.panels.texSplitRatio &&
		a.panels.texReviewWidthPx === b.panels.texReviewWidthPx &&
		a.panels.sidebarFilesTree.open === b.panels.sidebarFilesTree.open &&
		a.panels.sidebarFilesTree.widthPx === b.panels.sidebarFilesTree.widthPx
	);
}

/**
 * Clamp a desired rail width in px against the current viewport without ever
 * mutating the user's persisted `widthPx`.
 */
export function clampRailPx(
	desiredPx: number,
	viewportPx: number,
	limits: RailLimits,
): number {
	const safeDesired = Number.isFinite(desiredPx) ? desiredPx : limits.minPx;
	if (!Number.isFinite(viewportPx) || viewportPx <= 0) {
		return Math.round(
			Math.min(
				limits.maxStoredPx ?? safeDesired,
				Math.max(limits.minPx, safeDesired),
			),
		);
	}
	const maxPx = Math.floor(viewportPx * limits.maxRatio);
	if (maxPx < limits.minPx) {
		return Math.max(0, maxPx);
	}
	return Math.round(Math.min(Math.max(safeDesired, limits.minPx), maxPx));
}

export function clampPaperInfoHeightPx(
	desiredPx: number,
	containerHeightPx?: number,
): number {
	const base = Number.isFinite(desiredPx)
		? desiredPx
		: PAPER_INFO_DEFAULT_HEIGHT_PX;
	const maxHeight =
		typeof containerHeightPx === "number" &&
		Number.isFinite(containerHeightPx) &&
		containerHeightPx > 0
			? Math.max(
					PAPER_INFO_MIN_HEIGHT_PX,
					Math.floor(containerHeightPx * PAPER_INFO_MAX_RATIO),
				)
			: PAPER_INFO_MAX_STORED_HEIGHT_PX;
	return Math.round(
		Math.min(maxHeight, Math.max(PAPER_INFO_MIN_HEIGHT_PX, base)),
	);
}

export function normalizeVaultKey(vaultPath: string): string {
	const normalized = vaultPath.trim().replace(/\\/g, "/");
	const stripped = normalized.replace(/\/+$/, "");
	if (!stripped && normalized.startsWith("/")) return "/";
	return stripped;
}

export function normalizeTreeExpanded(paths: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of paths) {
		const cleaned = raw
			.trim()
			.replace(/\\/g, "/")
			.replace(/^\/+|\/+$/g, "");
		if (!cleaned || seen.has(cleaned)) continue;
		seen.add(cleaned);
		out.push(cleaned);
		if (out.length >= MAX_TREE_EXPANDED_PATHS) break;
	}
	return out;
}
