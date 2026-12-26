/**
 * Global chrome & sub-panel layout store (Zustand vanilla).
 *
 * Host XDG file (`chrome.json` via `layout_chrome_get` / `layout_chrome_patch`)
 * is the durable source of truth on desktop, synchronized across all open
 * Tauri windows via `layout:chrome-changed`. Non-Tauri browser builds and unit
 * tests fall back to `localStorage` with fresh-read-before-merge + `storage`
 * cross-tab sync.
 */

import { createStore } from "zustand/vanilla";
import {
	commands,
	events,
	type ChromeLayoutPatch as WireChromeLayoutPatch,
} from "@/generated/bindings";
import {
	migrateLegacyChromeLayout,
	sweepLegacySecondaryWindowKeys,
} from "@/lib/layout/migrate";
import {
	defaultTransientOverlays,
	type TransientShellOverlays,
} from "@/lib/layout/projection";
import {
	type ChromeLayoutPatch,
	type ChromeLayoutState,
	chromeLayoutsEqual,
	defaultChromeLayout,
	mergeChromePatch,
	normalizeChromeLayout,
	type PaperInfoPanelLayout,
	RAIL_RECORD_MIN_PX,
	RIGHT_SIDEBAR_DEFAULT_PX,
	SIDEBAR_DEFAULT_PX,
	type SidebarFilesTreeLayout,
} from "@/lib/layout/schema";
import { callCommand } from "@/lib/platform/ipc";
import { perfActive } from "@/lib/platform/perf";
import {
	readJsonStorage,
	type StorageLike,
	writeJsonStorage,
} from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { isTauri } from "@/lib/platform/tauri";

export const CHROME_LAYOUT_WEB_KEY = STORAGE_KEYS.chromeLayout;

type ChromeLayoutStoreState = {
	chrome: ChromeLayoutState;
	overlays: TransientShellOverlays;
	loaded: boolean;
};

export const chromeLayoutStore = createStore<ChromeLayoutStoreState>(() => ({
	chrome: defaultChromeLayout(),
	overlays: defaultTransientOverlays(),
	loaded: false,
}));

let loadPromise: Promise<ChromeLayoutState> | null = null;
let syncInitialized = false;
let syncUnlisten: (() => void) | null = null;
let patchQueue: Promise<void> = Promise.resolve();
let inFlightPatches = 0;

function webStorage(): StorageLike | null {
	try {
		if (typeof localStorage === "undefined") return null;
		return localStorage;
	} catch {
		return null;
	}
}

function readWebChromeLayout(storage: StorageLike | null = webStorage()): {
	layout: ChromeLayoutState;
	existed: boolean;
} {
	const raw = readJsonStorage<unknown>(CHROME_LAYOUT_WEB_KEY, null, storage);
	if (raw == null) {
		return { layout: defaultChromeLayout(), existed: false };
	}
	return { layout: normalizeChromeLayout(raw), existed: true };
}

function writeWebChromeLayout(
	layout: ChromeLayoutState,
	storage: StorageLike | null = webStorage(),
): void {
	if (perfActive()) return;
	writeJsonStorage(CHROME_LAYOUT_WEB_KEY, layout, storage);
}

export function getChromeLayout(): ChromeLayoutState {
	return chromeLayoutStore.getState().chrome;
}

export function getTransientOverlays(): TransientShellOverlays {
	return chromeLayoutStore.getState().overlays;
}

function applyExternalChromeLayout(raw: unknown): void {
	if (inFlightPatches > 0) return;
	const next = normalizeChromeLayout(raw);
	const current = chromeLayoutStore.getState().chrome;
	if (chromeLayoutsEqual(current, next)) return;
	chromeLayoutStore.setState({ chrome: next, loaded: true });
}

function queueHostChromePatch(patch: ChromeLayoutPatch): void {
	if (perfActive() || !isTauri()) return;
	inFlightPatches += 1;
	patchQueue = patchQueue
		.then(async () => {
			const updated = await callCommand(
				() => commands.layoutChromePatch(patch as WireChromeLayoutPatch),
				{ fallback: "layout_chrome_patch failed" },
			);
			if (inFlightPatches === 1) {
				const normalized = normalizeChromeLayout(updated);
				const current = chromeLayoutStore.getState().chrome;
				if (!chromeLayoutsEqual(current, normalized)) {
					chromeLayoutStore.setState({ chrome: normalized, loaded: true });
				}
			}
		})
		.catch(() => {
			// Best-effort persistence: optimistic state stays in memory.
		})
		.finally(() => {
			inFlightPatches = Math.max(0, inFlightPatches - 1);
		});
}

function persistChromePatch(
	patch: ChromeLayoutPatch,
	storage?: StorageLike | null,
): void {
	if (perfActive()) return;
	if (isTauri()) {
		queueHostChromePatch(patch);
		return;
	}
	// Web fallback: always re-read fresh JSON before merging so concurrent tabs
	// do not clobber sibling fields written from another context.
	const targetStorage = storage === undefined ? webStorage() : storage;
	const fresh = readWebChromeLayout(targetStorage);
	const base = fresh.existed
		? fresh.layout
		: chromeLayoutStore.getState().chrome;
	const merged = mergeChromePatch(base, patch);
	writeWebChromeLayout(merged, targetStorage);
}

/**
 * Hydrate `chromeLayoutStore` before first paint. Migrates legacy localStorage
 * keys once when no persisted v2/chrome.json exists yet, and sweeps orphaned
 * secondary-window keys from `localStorage`.
 */
export async function ensureChromeLayoutLoaded(
	viewportPx = typeof window !== "undefined" ? window.innerWidth : 1280,
): Promise<ChromeLayoutState> {
	if (chromeLayoutStore.getState().loaded) {
		return chromeLayoutStore.getState().chrome;
	}
	if (loadPromise) return loadPromise;
	loadPromise = (async () => {
		try {
			sweepLegacySecondaryWindowKeys();
			if (isTauri()) {
				const res = await callCommand(() => commands.layoutChromeGet(), {
					fallback: "layout_chrome_get failed",
				});
				let next = normalizeChromeLayout(res.layout);
				if (!res.existed) {
					const migrated = migrateLegacyChromeLayout(viewportPx);
					if (migrated) {
						next = mergeChromePatch(next, migrated);
						if (!perfActive()) {
							try {
								next = normalizeChromeLayout(
									await callCommand(
										() =>
											commands.layoutChromePatch(
												migrated as WireChromeLayoutPatch,
											),
										{ fallback: "layout_chrome_patch failed" },
									),
								);
							} catch {
								// Keep migrated in-memory state if Host write fails.
							}
						}
					}
				}
				chromeLayoutStore.setState({ chrome: next, loaded: true });
				return next;
			}

			const existing = readWebChromeLayout();
			let next = existing.layout;
			if (!existing.existed) {
				const migrated = migrateLegacyChromeLayout(viewportPx);
				if (migrated) {
					next = mergeChromePatch(next, migrated);
					writeWebChromeLayout(next);
				}
			}
			chromeLayoutStore.setState({ chrome: next, loaded: true });
			return next;
		} catch {
			const fallback = defaultChromeLayout();
			chromeLayoutStore.setState({ chrome: fallback, loaded: true });
			return fallback;
		} finally {
			loadPromise = null;
		}
	})();
	return loadPromise;
}

/** Subscribe to cross-window chrome layout updates (Tauri IPC event / Web storage). */
export function initChromeLayoutSync(): () => void {
	if (syncInitialized) return syncUnlisten ?? (() => {});
	syncInitialized = true;

	if (isTauri()) {
		let cancelled = false;
		let nativeUnlisten: (() => void) | null = null;
		void events.layoutChromeChanged
			.listen((event) => {
				if (!cancelled) applyExternalChromeLayout(event.payload);
			})
			.then((fn) => {
				if (cancelled) fn();
				else nativeUnlisten = fn;
			})
			.catch(() => {});
		syncUnlisten = () => {
			cancelled = true;
			nativeUnlisten?.();
			nativeUnlisten = null;
			syncInitialized = false;
			syncUnlisten = null;
		};
		return syncUnlisten;
	}

	if (typeof window !== "undefined") {
		const onStorage = (event: StorageEvent) => {
			if (event.key !== CHROME_LAYOUT_WEB_KEY || event.newValue == null) return;
			try {
				applyExternalChromeLayout(JSON.parse(event.newValue));
			} catch {
				// Ignore corrupt storage events.
			}
		};
		window.addEventListener("storage", onStorage);
		syncUnlisten = () => {
			window.removeEventListener("storage", onStorage);
			syncInitialized = false;
			syncUnlisten = null;
		};
		return syncUnlisten;
	}

	syncUnlisten = () => {
		syncInitialized = false;
		syncUnlisten = null;
	};
	return syncUnlisten;
}

/**
 * Apply an optimistic field-level patch to chrome layout and persist it
 * asynchronously (Host XDG or Web localStorage).
 */
export function patchChromeLayout(
	patch: ChromeLayoutPatch,
	storage?: StorageLike | null,
): void {
	const state = chromeLayoutStore.getState();
	const next = mergeChromePatch(state.chrome, patch);
	if (chromeLayoutsEqual(state.chrome, next) && state.loaded) {
		return;
	}
	chromeLayoutStore.setState({ chrome: next, loaded: true });
	persistChromePatch(patch, storage);
}

export function setLeftRailOpen(open: boolean): void {
	const { chrome, overlays } = chromeLayoutStore.getState();
	if (overlays.immersive) return;
	if (overlays.agentWindow) {
		if (overlays.agentWindowLeftOverride === open) return;
		chromeLayoutStore.setState({
			overlays: { ...overlays, agentWindowLeftOverride: open },
		});
		return;
	}
	if (chrome.readingMaximized) {
		// Opening/toggling left rail outside immersive exits reading maximize.
		if (!open) return;
		patchChromeLayout({
			readingMaximized: false,
			left: { open: true },
		});
		return;
	}
	if (chrome.left.open === open) return;
	patchChromeLayout({ left: { open } });
}

/** Docking starts with a closed rail. Its visibility stays local to this window. */
export function setBottomAgentView(viewId: string | null): void {
	const { overlays } = chromeLayoutStore.getState();
	if ((overlays.bottomAgent?.viewId ?? null) === viewId) return;
	chromeLayoutStore.setState({
		overlays: {
			...overlays,
			bottomAgent: viewId === null ? null : { viewId, railOpen: false },
		},
	});
}

export function setRightRailOpen(
	open: boolean,
	opts?: { exitReading?: boolean; preservePreset?: boolean },
): void {
	const { chrome, overlays } = chromeLayoutStore.getState();
	if (overlays.immersive) return;
	if (overlays.agentWindow) {
		if (
			overlays.agentWindowRightOverride === open &&
			overlays.agentWindowRightChanged
		) {
			return;
		}
		chromeLayoutStore.setState({
			overlays: {
				...overlays,
				agentWindowRightOverride: open,
				agentWindowRightChanged: true,
			},
		});
		return;
	}

	if (overlays.bottomAgent && overlays.bottomAgent.railOpen !== open) {
		chromeLayoutStore.setState({
			overlays: {
				...overlays,
				bottomAgent: { ...overlays.bottomAgent, railOpen: open },
			},
		});
	}
	const patch: ChromeLayoutPatch = {};
	let changed = false;
	if (!overlays.bottomAgent && chrome.right.open !== open) {
		patch.right = { open };
		changed = true;
	}
	const exitingReading =
		open && chrome.readingMaximized && opts?.exitReading !== false;
	if (exitingReading) {
		patch.readingMaximized = false;
		changed = true;
	}
	if (
		!opts?.preservePreset &&
		chrome.activePreset !== "none" &&
		(!chrome.readingMaximized || exitingReading)
	) {
		patch.activePreset = "none";
		changed = true;
	}
	if (!changed) return;
	patchChromeLayout(patch);
}

/**
 * Commit user-driven rail resize outcome for whichever side(s) changed.
 * Collapses to 0 preserve `widthPx`; widths >= RAIL_RECORD_MIN_PX update `widthPx`
 * and open state atomically.
 */
export function commitRailWidths(delta: {
	leftPx?: number;
	rightPx?: number;
	leftCollapsed?: boolean;
	rightCollapsed?: boolean;
}): void {
	const { chrome, overlays } = chromeLayoutStore.getState();
	if (overlays.immersive) return;

	const nextOverlays = { ...overlays };
	let overlayChanged = false;
	const patch: ChromeLayoutPatch = {};

	if (delta.leftCollapsed !== undefined) {
		if (overlays.agentWindow) {
			if (nextOverlays.agentWindowLeftOverride !== !delta.leftCollapsed) {
				nextOverlays.agentWindowLeftOverride = !delta.leftCollapsed;
				overlayChanged = true;
			}
		} else if (chrome.left.open !== !delta.leftCollapsed) {
			patch.left = { ...(patch.left ?? {}), open: !delta.leftCollapsed };
		}
	}
	if (delta.leftPx !== undefined && delta.leftPx >= RAIL_RECORD_MIN_PX) {
		const rounded = Math.round(delta.leftPx);
		patch.left = {
			...(patch.left ?? {}),
			widthPx: rounded,
			...(overlays.agentWindow ? {} : { open: true }),
		};
		if (overlays.agentWindow && nextOverlays.agentWindowLeftOverride !== true) {
			nextOverlays.agentWindowLeftOverride = true;
			overlayChanged = true;
		}
	}

	if (delta.rightCollapsed !== undefined) {
		if (overlays.agentWindow) {
			if (nextOverlays.agentWindowRightOverride !== !delta.rightCollapsed) {
				nextOverlays.agentWindowRightOverride = !delta.rightCollapsed;
				nextOverlays.agentWindowRightChanged = true;
				overlayChanged = true;
			}
		} else if (overlays.bottomAgent) {
			nextOverlays.bottomAgent = {
				...overlays.bottomAgent,
				railOpen: !delta.rightCollapsed,
			};
			overlayChanged = true;
		} else if (chrome.right.open !== !delta.rightCollapsed) {
			patch.right = { ...(patch.right ?? {}), open: !delta.rightCollapsed };
		}
	}
	if (delta.rightPx !== undefined && delta.rightPx >= RAIL_RECORD_MIN_PX) {
		const rounded = Math.round(delta.rightPx);
		patch.right = {
			...(patch.right ?? {}),
			widthPx: rounded,
			...(overlays.agentWindow ? {} : { open: true }),
		};
		if (overlays.agentWindow) {
			if (nextOverlays.agentWindowRightOverride !== true) {
				nextOverlays.agentWindowRightOverride = true;
				nextOverlays.agentWindowRightChanged = true;
				overlayChanged = true;
			}
		} else if (!chrome.readingMaximized && chrome.activePreset !== "none") {
			patch.activePreset = "none";
		}
	} else if (
		delta.rightCollapsed !== undefined &&
		!overlays.agentWindow &&
		!chrome.readingMaximized &&
		chrome.activePreset !== "none"
	) {
		patch.activePreset = "none";
	}

	if (overlayChanged) {
		chromeLayoutStore.setState({ overlays: nextOverlays });
	}
	if (
		patch.left !== undefined ||
		patch.right !== undefined ||
		patch.activePreset !== undefined
	) {
		patchChromeLayout(patch);
	}
}

export function resetRailWidth(side: "left" | "right"): void {
	const { overlays } = chromeLayoutStore.getState();
	if (overlays.immersive) return;
	if (side === "left") {
		patchChromeLayout({ left: { widthPx: SIDEBAR_DEFAULT_PX } });
		return;
	}
	const patch: ChromeLayoutPatch = {
		right: { widthPx: RIGHT_SIDEBAR_DEFAULT_PX },
	};
	if (!overlays.agentWindow) {
		patch.activePreset = "none";
	}
	patchChromeLayout(patch);
}

/**
 * Apply a persistent layout preset (`"agent"` | `"notes"`).
 * Intentionally leaves `left.open` and `left.widthPx` untouched.
 */
export function applyShellPreset(preset: "agent" | "notes"): void {
	const { overlays } = chromeLayoutStore.getState();
	if (overlays.immersive) return;
	if (overlays.bottomAgent)
		setRightRailOpen(preset === "agent", { preservePreset: true });
	patchChromeLayout({
		readingMaximized: false,
		activePreset: preset,
		right: { open: preset === "agent" },
	});
}

export function setReadingMaximized(active: boolean): void {
	const { overlays } = chromeLayoutStore.getState();
	if (overlays.immersive) return;
	patchChromeLayout({ readingMaximized: active });
}

export function clearActivePreset(): void {
	const { chrome } = chromeLayoutStore.getState();
	if (chrome.activePreset === "none") return;
	patchChromeLayout({ activePreset: "none" });
}

export function setAgentWindowOverlay(open: boolean): void {
	const { overlays } = chromeLayoutStore.getState();
	if (overlays.agentWindow === open) return;
	if (open) {
		chromeLayoutStore.setState({
			overlays: {
				...overlays,
				agentWindow: true,
				agentWindowLeftOverride: true,
				agentWindowRightOverride: false,
				agentWindowRightChanged: false,
			},
		});
		return;
	}
	const shouldPersistRight = overlays.agentWindowRightChanged;
	const nextRightOpen = Boolean(overlays.agentWindowRightOverride);
	chromeLayoutStore.setState({
		overlays: {
			...overlays,
			agentWindow: false,
			agentWindowLeftOverride: null,
			agentWindowRightOverride: null,
			agentWindowRightChanged: false,
		},
	});
	if (shouldPersistRight && !overlays.immersive) {
		patchChromeLayout({ right: { open: nextRightOpen } });
	}
}

export function setImmersiveOverlay(active: boolean): void {
	const { overlays } = chromeLayoutStore.getState();
	if (overlays.immersive === active) return;
	chromeLayoutStore.setState({
		overlays: { ...overlays, immersive: active },
	});
}

export function setPaperInfoLayout(patch: Partial<PaperInfoPanelLayout>): void {
	patchChromeLayout({ panels: { paperInfo: patch } });
}

export function setNotesSplitRatio(ratio: number): void {
	if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return;
	patchChromeLayout({ panels: { notesSplitRatio: ratio } });
}

export function setTexSplitRatio(ratio: number): void {
	if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return;
	patchChromeLayout({ panels: { texSplitRatio: ratio } });
}

export function setTexReviewWidthPx(widthPx: number): void {
	if (!Number.isFinite(widthPx)) return;
	patchChromeLayout({ panels: { texReviewWidthPx: Math.round(widthPx) } });
}

export function setSidebarFilesTreeLayout(
	patch: Partial<SidebarFilesTreeLayout>,
): void {
	patchChromeLayout({ panels: { sidebarFilesTree: patch } });
}

export function resetChromeLayoutStoreForTests(
	initial?: Partial<ChromeLayoutState>,
	opts?: { loaded?: boolean },
): void {
	loadPromise = null;
	inFlightPatches = 0;
	patchQueue = Promise.resolve();
	const base = defaultChromeLayout();
	chromeLayoutStore.setState({
		chrome: initial ? normalizeChromeLayout({ ...base, ...initial }) : base,
		overlays: defaultTransientOverlays(),
		loaded: opts?.loaded ?? true,
	});
}
