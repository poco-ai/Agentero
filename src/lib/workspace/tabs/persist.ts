import type { Json } from "@/generated/bindings";
import type { AgentSessionRef } from "@/lib/agent/session-ref";
import {
	getCachedWorkspaceLayout,
	isWorkspaceLayoutUnreadable,
	markWorkspaceLayoutUnreadable,
	patchWorkspaceLayout,
} from "@/lib/layout";
import { isRemoteArxivPath } from "@/lib/paper";
import { perfActive } from "@/lib/platform/perf";
import {
	readStorageRaw,
	removeStorageKey,
	writeStorageRaw,
} from "@/lib/platform/storage";
import {
	legacyPaneKindFromId,
	legacyPathFromPanelId,
	tabIdForPath,
} from "@/lib/workspace/tabs/model";
import type {
	DocTab,
	PanelPersistParams,
	PersistedTab,
	PersistedTabs,
	TabPaneKind,
} from "@/lib/workspace/tabs/types";
import { isCenterViewMode } from "@/lib/workspace/viewer";

const TABS_STORAGE_KEY = "agentero-open-tabs";
const TABS_ROLLBACK_KEY = "agentero-open-tabs.rollback";
/** Set once the main window has its own layout, so the legacy key is not adopted again. */
const TABS_MIGRATED_KEY = "agentero-open-tabs.migrated";

/** Tracks last unreadable state across legacy `persistedLayoutIsUnreadable()` checks. */
let lastReadUnreadable = false;
/** This process already attached the legacy global layout to one vault. */
let legacyClaimed = false;

export function persistedLayoutIsUnreadable(vaultPath?: string): boolean {
	if (vaultPath) return isWorkspaceLayoutUnreadable(vaultPath);
	return lastReadUnreadable;
}

/**
 * False when this write would erase a snapshot that could not be restored.
 * An empty Dockview snapshot is treated the same as null.
 */
export function shouldWritePersistedLayout(
	layout: unknown | null,
	vaultPath?: string,
): boolean {
	const unreadable = vaultPath
		? isWorkspaceLayoutUnreadable(vaultPath) || lastReadUnreadable
		: lastReadUnreadable;
	if (!unreadable) return true;
	if (layout == null || typeof layout !== "object" || Array.isArray(layout)) {
		return false;
	}
	const panels = (layout as { panels?: Record<string, unknown> }).panels;
	return Boolean(panels && Object.keys(panels).length > 0);
}

/** Copy the legacy global key into rollback storage once if still present. */
function retainPrimaryRawForRollback(): void {
	if (readStorageRaw(TABS_ROLLBACK_KEY).status !== "missing") return;
	const current = readStorageRaw(TABS_STORAGE_KEY);
	if (current.status !== "present") return;
	writeStorageRaw(TABS_ROLLBACK_KEY, current.raw);
}

export function panelPersistParams(tab: DocTab): PanelPersistParams {
	return {
		panelId: tab.id,
		path: tab.path,
		mode: tab.mode,
		title: tab.title,
		...(tab.texLive ? { texLive: true } : {}),
		...(tab.texRoot ? { texRoot: tab.texRoot } : {}),
		...(tab.writingRoot ? { writingRoot: tab.writingRoot } : {}),
		...(tab.pane === "split" || tab.pane === "translation"
			? { pane: tab.pane }
			: {}),
		...(tab.kind === "agent"
			? {
					agentScopeId: tab.agentScopeId ?? null,
					...(tab.agentSessionRef
						? { agentSessionRef: tab.agentSessionRef }
						: {}),
				}
			: {}),
	};
}

function isAgentSessionRef(value: unknown): value is AgentSessionRef {
	if (!value || typeof value !== "object") return false;
	const ref = value as Record<string, unknown>;
	return (
		typeof ref.id === "string" &&
		typeof ref.agentId === "string" &&
		typeof ref.providerSessionId === "string"
	);
}

type LayoutPanelState = {
	id?: string;
	params?: {
		panelId?: string;
		path?: string;
		mode?: string;
		title?: string;
		texLive?: boolean;
		texRoot?: string;
		writingRoot?: string;
		pane?: string;
		agentScopeId?: string | null;
		agentSessionRef?: unknown;
	};
};

function persistedPane(value: string | undefined): TabPaneKind | undefined {
	return value === "split" || value === "translation" ? value : undefined;
}

type LayoutLeafData = {
	id?: string;
	views?: string[];
	activeView?: string;
};

/**
 * Walk a SerializedDockview grid for the active panel id
 * (activeGroup → leaf activeView).
 */
function findActivePanelIdInLayout(layout: {
	activeGroup?: string;
	grid?: { root?: unknown };
}): string | null {
	const activeGroup = layout.activeGroup;
	const walk = (node: unknown): string | null => {
		if (!node || typeof node !== "object") return null;
		const n = node as { type?: string; data?: unknown };
		if (n.type === "leaf" && n.data && typeof n.data === "object") {
			const data = n.data as LayoutLeafData;
			if (activeGroup && data.id !== activeGroup) return null;
			return data.activeView ?? data.views?.[0] ?? null;
		}
		if (n.type === "branch" && Array.isArray(n.data)) {
			for (const child of n.data) {
				const hit = walk(child);
				if (hit) return hit;
			}
		}
		return null;
	};
	return walk(layout.grid?.root) ?? null;
}

/**
 * Derive flat panel list + active id from a dockview `toJSON()` snapshot.
 * Prefers `params.path` / `params.mode`. A missing path may fall back to a
 * legacy path-shaped panel id. Opaque `view-` ids are not file paths.
 */
export function extractTabsFromLayout(layout: unknown): {
	tabs: PersistedTab[];
	activeId: string | null;
} {
	if (!layout || typeof layout !== "object") {
		return { tabs: [], activeId: null };
	}
	const l = layout as {
		panels?: Record<string, LayoutPanelState>;
		activeGroup?: string;
		grid?: { root?: unknown };
	};
	if (!l.panels || typeof l.panels !== "object") {
		return { tabs: [], activeId: null };
	}
	const tabs: PersistedTab[] = [];
	const seen = new Set<string>();
	for (const [id, panel] of Object.entries(l.panels)) {
		const panelId =
			typeof panel.params?.panelId === "string" && panel.params.panelId
				? panel.params.panelId
				: id;
		const paramsPath =
			typeof panel.params?.path === "string" && panel.params.path
				? panel.params.path
				: "";
		const path = paramsPath || legacyPathFromPanelId(panelId) || "";
		if (!path || isRemoteArxivPath(path)) continue;
		const mode = isCenterViewMode(panel.params?.mode)
			? panel.params.mode
			: "markdown";
		const title =
			typeof panel.params?.title === "string" && panel.params.title.trim()
				? panel.params.title
				: undefined;
		const pane =
			persistedPane(panel.params?.pane) ?? legacyPaneKindFromId(panelId);
		const agentScopeId = panel.params?.agentScopeId;
		const agentSessionRef = isAgentSessionRef(panel.params?.agentSessionRef)
			? panel.params.agentSessionRef
			: undefined;
		if (seen.has(panelId)) continue;
		seen.add(panelId);
		tabs.push({
			id: panelId,
			path,
			mode,
			title,
			...(pane ? { pane } : {}),
			...(panel.params?.texLive === true ? { texLive: true } : {}),
			...(typeof panel.params?.texRoot === "string" &&
			panel.params.texRoot.trim()
				? { texRoot: panel.params.texRoot }
				: {}),
			...(typeof panel.params?.writingRoot === "string" &&
			panel.params.writingRoot.trim()
				? { writingRoot: panel.params.writingRoot }
				: {}),
			...(typeof agentScopeId === "string" || agentScopeId === null
				? { agentScopeId }
				: {}),
			...(agentSessionRef ? { agentSessionRef } : {}),
		});
	}
	const activeId = findActivePanelIdInLayout(l);
	return {
		tabs,
		activeId:
			activeId && seen.has(activeId)
				? activeId
				: tabs[0]
					? (tabs[0].id ?? tabIdForPath(tabs[0].path))
					: null,
	};
}

function parseMainDockValue(raw: unknown): PersistedTabs | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as {
		panels?: unknown;
		tabs?: Array<{ path?: string; mode?: string }>;
		activeIndex?: number;
	};
	if (rec.panels && typeof rec.panels === "object") {
		const extracted = extractTabsFromLayout(raw);
		if (!extracted.tabs.length) return null;
		return {
			tabs: extracted.tabs,
			activeId: extracted.activeId,
			layout: raw,
		};
	}
	if (!Array.isArray(rec.tabs) || !rec.tabs.length) return null;
	const flat: PersistedTab[] = [];
	const seen = new Set<string>();
	for (const pt of rec.tabs) {
		if (!pt || typeof pt.path !== "string" || !pt.path) continue;
		if (isRemoteArxivPath(pt.path)) continue;
		const id = tabIdForPath(pt.path);
		if (seen.has(id)) continue;
		seen.add(id);
		flat.push({
			id,
			path: pt.path,
			mode: isCenterViewMode(pt.mode) ? pt.mode : "markdown",
		});
	}
	if (!flat.length) return null;
	const idx = Math.min(Math.max(0, rec.activeIndex ?? 0), flat.length - 1);
	const activePath = flat[idx]?.path;
	return {
		tabs: flat,
		activeId: activePath ? tabIdForPath(activePath) : null,
		layout: null,
	};
}

function readPersistedKey(key: string): PersistedTabs | null {
	const stored = readStorageRaw(key);
	if (stored.status === "missing" || stored.status === "unavailable") {
		lastReadUnreadable = false;
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(stored.raw);
	} catch {
		lastReadUnreadable = true;
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		lastReadUnreadable = true;
		return null;
	}
	const record = parsed as { layout?: unknown };
	const result = parseMainDockValue(record.layout ?? parsed);
	lastReadUnreadable = result == null;
	return result;
}

/**
 * Read the legacy global layout key (clears the in-process claim for tests).
 */
export function loadPersistedTabs(): PersistedTabs | null {
	legacyClaimed = false;
	return readPersistedKey(TABS_STORAGE_KEY);
}

/**
 * Legacy localStorage key builder (retained for migration & test compatibility).
 */
export function workspaceLayoutStorageKey(
	label: string,
	vaultPath: string,
): string {
	const vault = vaultPath.replace(/[\\/]+$/, "");
	return `agentero-open-tabs::${encodeURIComponent(label)}::${encodeURIComponent(vault)}`;
}

function markLegacyLayoutMigrated(): void {
	if (readStorageRaw(TABS_MIGRATED_KEY).status !== "missing") return;
	writeStorageRaw(TABS_MIGRATED_KEY, "1");
}

/**
 * Layout for this window and vault.
 * Only the primary `"main"` non-fresh window reads persisted workspace state.
 */
export function loadWindowVaultLayout(
	label: string,
	vaultPath: string,
	fresh: boolean,
): PersistedTabs | null {
	if (!vaultPath || label !== "main" || fresh) {
		lastReadUnreadable = false;
		return null;
	}
	if (isWorkspaceLayoutUnreadable(vaultPath)) {
		lastReadUnreadable = true;
		return null;
	}
	const cached = getCachedWorkspaceLayout(vaultPath, {
		label,
		fresh,
		skipLegacy: true,
	});
	if (cached?.mainDock != null) {
		const parsed = parseMainDockValue(cached.mainDock);
		if (!parsed) {
			markWorkspaceLayoutUnreadable(vaultPath, true);
			lastReadUnreadable = true;
			return null;
		}
		markLegacyLayoutMigrated();
		lastReadUnreadable = false;
		return parsed;
	}

	const legacyScoped = readStorageRaw(
		workspaceLayoutStorageKey(label, vaultPath),
	);
	if (legacyScoped.status === "present") {
		const parsed = readPersistedKey(
			workspaceLayoutStorageKey(label, vaultPath),
		);
		if (!parsed) {
			markWorkspaceLayoutUnreadable(vaultPath, true);
			return null;
		}
		markLegacyLayoutMigrated();
		return parsed;
	}

	lastReadUnreadable = false;
	if (legacyClaimed || readStorageRaw(TABS_MIGRATED_KEY).status !== "missing") {
		return null;
	}
	legacyClaimed = true;
	return readPersistedKey(TABS_STORAGE_KEY);
}

function hasPanels(layout: unknown | null): layout is Record<string, unknown> {
	if (layout == null || typeof layout !== "object" || Array.isArray(layout)) {
		return false;
	}
	const panels = (layout as { panels?: Record<string, unknown> }).panels;
	return Boolean(panels && Object.keys(panels).length > 0);
}

/** Legacy global save (kept only for legacy migration tests). */
export function savePersistedTabs(layout: unknown | null): void {
	if (perfActive()) return;
	retainPrimaryRawForRollback();
	if (!hasPanels(layout)) {
		removeStorageKey(TABS_STORAGE_KEY);
		return;
	}
	writeStorageRaw(TABS_STORAGE_KEY, JSON.stringify({ layout }));
}

/**
 * Persist main Dockview layout for this vault via the unified workspace store.
 * Secondary windows (`⌘N`) and `perfActive()` runs are no-ops.
 */
export function saveWorkspaceLayout(
	label: string,
	vaultPath: string,
	layout: unknown | null,
): void {
	if (perfActive() || !vaultPath || label !== "main") return;
	if (!shouldWritePersistedLayout(layout, vaultPath)) return;
	retainPrimaryRawForRollback();
	removeStorageKey(workspaceLayoutStorageKey(label, vaultPath));
	if (hasPanels(layout)) {
		patchWorkspaceLayout(
			vaultPath,
			{ mainDock: layout as Json },
			{ label, fresh: false },
		);
		markWorkspaceLayoutUnreadable(vaultPath, false);
		lastReadUnreadable = false;
	} else {
		patchWorkspaceLayout(
			vaultPath,
			{ clearMainDock: true },
			{ label, fresh: false },
		);
		markWorkspaceLayoutUnreadable(vaultPath, false);
		lastReadUnreadable = false;
	}
	markLegacyLayoutMigrated();
}
