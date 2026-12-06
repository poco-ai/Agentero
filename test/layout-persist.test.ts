import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	CHROME_LAYOUT_WEB_KEY,
	chromeLayoutStore,
	chromeLayoutsEqual,
	clampPaperInfoHeightPx,
	clampRailPx,
	commitRailWidths,
	defaultChromeLayout,
	defaultTransientOverlays,
	deriveEffectiveShell,
	ensureChromeLayoutLoaded,
	flushPendingLayouts,
	initChromeLayoutSync,
	LEFT_RAIL_LIMITS,
	mergeChromePatch,
	migrateLegacyChromeLayout,
	migrateLegacyWorkspaceLayout,
	normalizeChromeLayout,
	normalizeTreeExpanded,
	normalizeVaultKey,
	patchChromeLayout,
	RIGHT_RAIL_LIMITS,
	RIGHT_SIDEBAR_DEFAULT_PX,
	registerLayoutFlush,
	resetChromeLayoutStoreForTests,
	resetRailWidth,
	SIDEBAR_DEFAULT_PX,
	sweepLegacySecondaryWindowKeys,
} from "@/lib/layout";
import {
	LAYOUT_MODE_RIGHT_RATIOS,
	layoutModeRightCollapsed,
	layoutModeRightRatio,
} from "@/lib/shell/layout-presets";

function makeStorage(initial?: Record<string, unknown>) {
	const map = new Map<string, string>();
	if (initial) {
		for (const [k, v] of Object.entries(initial)) {
			map.set(k, typeof v === "string" ? v : JSON.stringify(v));
		}
	}
	const storage = {
		get length() {
			return map.size;
		},
		key: (index: number) => [...map.keys()][index] ?? null,
		getItem: (key: string) => map.get(key) ?? null,
		setItem: (key: string, value: string) => {
			map.set(key, value);
		},
		removeItem: (key: string) => {
			map.delete(key);
		},
	};
	return { storage, map };
}

beforeEach(() => {
	resetChromeLayoutStoreForTests();
	vi.unstubAllGlobals();
});

describe("layout schema & clamping", () => {
	it("normalizes out-of-bounds values and corrupt roots cleanly", () => {
		const normalized = normalizeChromeLayout({
			left: { open: false, widthPx: 9999 },
			right: { open: true, widthPx: 40 },
			readingMaximized: true,
			activePreset: "bogus",
			panels: {
				paperInfo: { open: false, heightPx: 10 },
				notesSplitRatio: 0.99,
				texSplitRatio: 0.01,
				texReviewWidthPx: 2000,
				sidebarFilesTree: { open: false, widthPx: 999 },
			},
		});
		expect(normalized.left).toEqual({ open: false, widthPx: 480 });
		expect(normalized.right).toEqual({ open: true, widthPx: 260 });
		expect(normalized.readingMaximized).toBe(true);
		expect(normalized.activePreset).toBe("none");
		expect(normalized.panels).toEqual({
			paperInfo: { open: false, heightPx: 120 },
			notesSplitRatio: 0.85,
			texSplitRatio: 0.24,
			texReviewWidthPx: 560,
			sidebarFilesTree: { open: false, widthPx: 480 },
		});

		expect(
			chromeLayoutsEqual(normalizeChromeLayout("bad"), defaultChromeLayout()),
		).toBe(true);
	});

	it("clamps rail px against viewport without returning null on degenerate windows", () => {
		expect(clampRailPx(100, 1000, LEFT_RAIL_LIMITS)).toBe(160);
		expect(clampRailPx(450, 1000, LEFT_RAIL_LIMITS)).toBe(300);
		expect(clampRailPx(600, 1000, RIGHT_RAIL_LIMITS)).toBe(500);
		// Narrow 500px window -> max 250px (< min 260): safely returns 250 without null.
		expect(clampRailPx(400, 500, RIGHT_RAIL_LIMITS)).toBe(250);
	});

	it("clamps paperInfo height to 60% of sidebar container", () => {
		expect(clampPaperInfoHeightPx(500, 600)).toBe(360);
		expect(clampPaperInfoHeightPx(80, 600)).toBe(120);
	});

	it("normalizes vault keys and deduplicates/caps treeExpanded paths at 500", () => {
		expect(normalizeVaultKey("/Users/alice/Vault/")).toBe("/Users/alice/Vault");
		expect(normalizeVaultKey("C:\\Vault\\Papers\\")).toBe("C:/Vault/Papers");
		const raw = Array.from({ length: 550 }, (_, i) =>
			i === 0 ? "/papers\\intro/" : i === 1 ? "papers/intro" : `notes/n${i}`,
		);
		const normalized = normalizeTreeExpanded(raw);
		expect(normalized).toHaveLength(500);
		expect(normalized[0]).toBe("papers/intro");
	});
});

describe("projection overlays", () => {
	it("applies immersive > agentWindow > readingMaximized > base without mutating widthPx", () => {
		const chrome = mergeChromePatch(defaultChromeLayout(), {
			left: { open: true, widthPx: 240 },
			right: { open: true, widthPx: 420 },
			activePreset: "agent",
		});

		const narrowed = deriveEffectiveShell(
			chrome,
			defaultTransientOverlays(),
			760,
		);
		expect(narrowed.rightPx).toBe(380);
		expect(chrome.right.widthPx).toBe(420);

		const reading = deriveEffectiveShell(
			mergeChromePatch(chrome, { readingMaximized: true }),
			defaultTransientOverlays(),
			1280,
		);
		expect(reading).toMatchObject({
			leftOpen: false,
			rightOpen: false,
			dockMaximized: true,
			chromeHidden: false,
			layoutMode: "reading",
			leftPx: 240,
			rightPx: 420,
		});

		const agentWin = deriveEffectiveShell(
			chrome,
			{
				...defaultTransientOverlays(),
				agentWindow: true,
				agentWindowLeftOverride: true,
				agentWindowRightOverride: false,
			},
			1280,
		);
		expect(agentWin).toMatchObject({
			leftOpen: true,
			rightOpen: false,
			dockMaximized: false,
			chromeHidden: false,
		});

		const immersive = deriveEffectiveShell(
			chrome,
			{
				...defaultTransientOverlays(),
				agentWindow: true,
				immersive: true,
			},
			1280,
		);
		expect(immersive).toMatchObject({
			leftOpen: false,
			rightOpen: false,
			dockMaximized: true,
			chromeHidden: true,
		});
	});
});

describe("legacy migration & secondary-window GC", () => {
	it("migrates legacy ratio shell layout and sub-panel keys into pixel ChromeLayout", () => {
		const { storage } = makeStorage({
			"agentero.shellLayout.v1": {
				lastMode: "custom",
				lastPreset: "agent",
				aiWidth: 0.35,
				widths: { agent: { left: 0.22 } },
				customRails: { leftCollapsed: true, rightOpen: true },
			},
			"agentero.paperInfoHeight": 280,
			"agentero.notesSplitRatio.v1": 0.52,
			"agentero-tex-review-width": 410,
		});
		const migrated = migrateLegacyChromeLayout(1000, storage);
		expect(migrated).toEqual({
			left: { open: false, widthPx: 220 },
			right: { open: true, widthPx: 350 },
			readingMaximized: false,
			// lastMode was "custom", so base preset stays "none" and customRails governs.
			activePreset: "none",
			panels: {
				paperInfo: { heightPx: 280 },
				notesSplitRatio: 0.52,
				texReviewWidthPx: 410,
			},
		});
	});

	it("migrates reading mode preserving underlying preset", () => {
		const { storage } = makeStorage({
			"agentero.shellLayout.v1": {
				lastMode: "reading",
				lastPreset: "agent",
				aiWidth: 0.36,
			},
		});
		expect(migrateLegacyChromeLayout(1000, storage)).toEqual({
			left: { open: true },
			right: { open: true, widthPx: 360 },
			readingMaximized: true,
			activePreset: "agent",
		});
	});

	it("migrates legacy workspace dock & sidebar dock while stripping expanded", () => {
		const { storage } = makeStorage({
			"agentero-open-tabs::main::%2Fvault": {
				layout: { panels: { p1: { id: "p1" } } },
			},
			"agentero-sidebar-tabs::main::/vault": {
				tabs: [{ viewId: "v1", target: { kind: "agent", scopeId: null } }],
				activeViewId: "v1",
				lastAgentViewId: "v1",
				expanded: true,
			},
		});
		const patch = migrateLegacyWorkspaceLayout("/vault/", storage);
		expect(patch).toEqual({
			mainDock: { panels: { p1: { id: "p1" } } },
			sidebarDock: {
				tabs: [{ viewId: "v1", target: { kind: "agent", scopeId: null } }],
				activeViewId: "v1",
				lastAgentViewId: "v1",
			},
		});
		expect("expanded" in (patch?.sidebarDock as Record<string, unknown>)).toBe(
			false,
		);
	});

	it("sweeps orphaned agentero-<uuid> secondary-window keys while preserving main", () => {
		const { storage, map } = makeStorage({
			"agentero-open-tabs::main::%2Fvault": "keep",
			"agentero-sidebar-tabs::main::/vault": "keep",
			"agentero-open-tabs::agentero-1234::%2Fvault": "drop",
			"agentero-sidebar-tabs::agentero-1234::/vault": "drop",
		});
		const removed = sweepLegacySecondaryWindowKeys(storage);
		expect(removed).toBe(2);
		expect(map.has("agentero-open-tabs::main::%2Fvault")).toBe(true);
		expect(map.has("agentero-sidebar-tabs::main::/vault")).toBe(true);
		expect(map.has("agentero-open-tabs::agentero-1234::%2Fvault")).toBe(false);
		expect(map.has("agentero-sidebar-tabs::agentero-1234::/vault")).toBe(false);
	});
});

describe("chromeStore persistence, multi-window merge, and flush registry", () => {
	it("merges sibling fields from fresh storage instead of clobbering across windows", () => {
		const { storage, map } = makeStorage({
			[CHROME_LAYOUT_WEB_KEY]: mergeChromePatch(defaultChromeLayout(), {
				right: { open: true, widthPx: 440 },
			}),
		});
		// Local in-memory cache still holds stale default right width (320px).
		resetChromeLayoutStoreForTests({ left: { open: true, widthPx: 200 } });
		patchChromeLayout({ left: { open: false } }, storage);
		const written = JSON.parse(map.get(CHROME_LAYOUT_WEB_KEY) ?? "{}");
		expect(written.left.open).toBe(false);
		expect(written.right).toEqual({ open: true, widthPx: 440 });
	});

	it("syncs external storage events across web contexts and resets rail defaults cleanly", async () => {
		const { storage } = makeStorage();
		const listeners = new Map<string, Set<(e: StorageEvent) => void>>();
		vi.stubGlobal("localStorage", storage);
		vi.stubGlobal("window", {
			innerWidth: 1200,
			addEventListener: (type: string, fn: (e: StorageEvent) => void) => {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type)?.add(fn);
			},
			removeEventListener: (type: string, fn: (e: StorageEvent) => void) => {
				listeners.get(type)?.delete(fn);
			},
		});
		resetChromeLayoutStoreForTests(undefined, { loaded: false });
		await ensureChromeLayoutLoaded(1200);
		const unlisten = initChromeLayoutSync();
		try {
			const incoming = mergeChromePatch(defaultChromeLayout(), {
				right: { open: true, widthPx: 480 },
			});
			for (const fn of listeners.get("storage") ?? []) {
				fn({
					key: CHROME_LAYOUT_WEB_KEY,
					newValue: JSON.stringify(incoming),
				} as StorageEvent);
			}
			expect(chromeLayoutStore.getState().chrome.right).toEqual({
				open: true,
				widthPx: 480,
			});

			resetRailWidth("right");
			resetRailWidth("left");
			expect(chromeLayoutStore.getState().chrome.right.widthPx).toBe(
				RIGHT_SIDEBAR_DEFAULT_PX,
			);
			expect(chromeLayoutStore.getState().chrome.left.widthPx).toBe(
				SIDEBAR_DEFAULT_PX,
			);

			commitRailWidths({ rightPx: 45, rightCollapsed: true });
			expect(chromeLayoutStore.getState().chrome.right).toEqual({
				open: false,
				widthPx: RIGHT_SIDEBAR_DEFAULT_PX,
			});
		} finally {
			unlisten();
		}
	});

	it("runs registered flush handlers without throwing", () => {
		const calls: string[] = [];
		const offA = registerLayoutFlush(() => {
			calls.push("a");
		});
		const offB = registerLayoutFlush(() => {
			throw new Error("ignored");
		});
		const offC = registerLayoutFlush(() => {
			calls.push("c");
		});
		flushPendingLayouts();
		expect(calls).toEqual(["a", "c"]);
		offA();
		offB();
		offC();
	});
});

describe("layout presets", () => {
	it("allocates Agent one third of the reading area in Agent mode", () => {
		expect(layoutModeRightRatio("agent")).toBeCloseTo(1 / 3);
	});

	it("collapses Agent in Notes mode", () => {
		expect(layoutModeRightCollapsed("notes")).toBe(true);
		expect(LAYOUT_MODE_RIGHT_RATIOS.notes).toBe(0);
	});

	it("collapses Agent in Reading mode", () => {
		expect(layoutModeRightCollapsed("reading")).toBe(true);
	});
});
