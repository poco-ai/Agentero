/** @vitest-environment happy-dom */
import { beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_PINNED_LAUNCHER_ITEMS,
	parsePinnedLauncherItems,
	readPinnedLauncherItems,
	reloadPinnedLauncherItems,
	SIDEBAR_LAUNCHER_ITEM_IDS,
	SIDEBAR_LAUNCHER_PINS_STORAGE_KEY,
	setLauncherItemPinned,
	sidebarLauncherPinsStore,
	toggleLauncherItemPin,
	togglePinnedLauncherItem,
	writePinnedLauncherItems,
} from "@/lib/shell/sidebar-launcher-pins";

describe("sidebar-launcher-pins", () => {
	beforeEach(() => {
		localStorage.clear();
		reloadPinnedLauncherItems();
	});

	it("defaults to the 4 pinned items excluding terminal and graph", () => {
		expect(DEFAULT_PINNED_LAUNCHER_ITEMS).toEqual([
			"agent",
			"notes",
			"files",
			"browser",
		]);
		expect(DEFAULT_PINNED_LAUNCHER_ITEMS).not.toContain("terminal");
		expect(DEFAULT_PINNED_LAUNCHER_ITEMS).not.toContain("graph");
		expect(readPinnedLauncherItems()).toEqual(DEFAULT_PINNED_LAUNCHER_ITEMS);
		expect(sidebarLauncherPinsStore.getState().pinnedIds).toEqual(
			DEFAULT_PINNED_LAUNCHER_ITEMS,
		);
	});

	it("toggles pin and unpin while preserving canonical item order", () => {
		const withTerminal = togglePinnedLauncherItem(
			DEFAULT_PINNED_LAUNCHER_ITEMS,
			"terminal",
		);
		expect(withTerminal).toEqual([
			"agent",
			"notes",
			"files",
			"browser",
			"terminal",
		]);

		const withGraph = togglePinnedLauncherItem(withTerminal, "graph", true);
		expect(withGraph).toEqual([...SIDEBAR_LAUNCHER_ITEM_IDS]);

		const withoutNotes = togglePinnedLauncherItem(withGraph, "notes", false);
		expect(withoutNotes).toEqual([
			"agent",
			"files",
			"graph",
			"browser",
			"terminal",
		]);
	});

	it("persists changes to localStorage and restores them on reload", () => {
		setLauncherItemPinned("graph", true);
		toggleLauncherItemPin("browser");

		expect(sidebarLauncherPinsStore.getState().pinnedIds).toEqual([
			"agent",
			"notes",
			"files",
			"graph",
		]);
		expect(
			JSON.parse(
				localStorage.getItem(SIDEBAR_LAUNCHER_PINS_STORAGE_KEY) ?? "null",
			),
		).toEqual(["agent", "notes", "files", "graph"]);

		// Simulate state drift before reload from persisted storage
		sidebarLauncherPinsStore.setState({ pinnedIds: ["terminal"] });
		expect(reloadPinnedLauncherItems()).toEqual([
			"agent",
			"notes",
			"files",
			"graph",
		]);
		expect(sidebarLauncherPinsStore.getState().pinnedIds).toEqual([
			"agent",
			"notes",
			"files",
			"graph",
		]);
	});

	it("preserves an explicitly empty pinned list when all items are unpinned", () => {
		for (const id of DEFAULT_PINNED_LAUNCHER_ITEMS) {
			setLauncherItemPinned(id, false);
		}
		expect(sidebarLauncherPinsStore.getState().pinnedIds).toEqual([]);
		expect(localStorage.getItem(SIDEBAR_LAUNCHER_PINS_STORAGE_KEY)).toBe("[]");
		expect(reloadPinnedLauncherItems()).toEqual([]);
	});

	it("falls back to the default 4 items on malformed or unknown storage values", () => {
		const corruptedPayloads = [
			"{not-json",
			"null",
			"42",
			'{"agent":true}',
			'"agent"',
			"[123, null]",
			'["agent", 99]',
			'["unknown", "legacy"]',
		];
		for (const payload of corruptedPayloads) {
			expect(parsePinnedLauncherItems(payload)).toEqual(
				DEFAULT_PINNED_LAUNCHER_ITEMS,
			);
		}

		// Mixed valid + unknown entries keep valid items in canonical order
		expect(
			parsePinnedLauncherItems('["terminal", "unknown", "agent", "terminal"]'),
		).toEqual(["agent", "terminal"]);

		// Corrupt persisted value falls back cleanly on reload
		localStorage.setItem(SIDEBAR_LAUNCHER_PINS_STORAGE_KEY, "{broken");
		expect(reloadPinnedLauncherItems()).toEqual(DEFAULT_PINNED_LAUNCHER_ITEMS);

		// Storage errors fall back without throwing
		const throwingStorage = {
			getItem: () => {
				throw new Error("denied");
			},
			setItem: () => {
				throw new Error("quota");
			},
		};
		expect(readPinnedLauncherItems(throwingStorage)).toEqual(
			DEFAULT_PINNED_LAUNCHER_ITEMS,
		);
		expect(
			writePinnedLauncherItems(["graph", "agent"], throwingStorage),
		).toEqual(["agent", "graph"]);
	});
});
