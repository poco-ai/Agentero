import { afterEach, describe, expect, it, vi } from "vitest";

import {
	closeOverlayById,
	closeTopOverlay,
	getOverlayStackSnapshot,
	isAnyModalOverlayOpen,
	isAnyOverlayOpen,
	OVERLAY_PRIORITY,
	pushOverlay,
} from "@/lib/shell/overlay-stack";

afterEach(() => {
	while (isAnyOverlayOpen()) {
		closeTopOverlay();
	}
});

describe("overlay-stack", () => {
	it("pushes and closes top first (LIFO)", () => {
		const a = vi.fn();
		const b = vi.fn();
		pushOverlay({ id: "a", close: a });
		pushOverlay({ id: "b", close: b });

		expect(isAnyOverlayOpen()).toBe(true);
		expect(getOverlayStackSnapshot().map((h) => h.id)).toEqual(["a", "b"]);

		expect(closeTopOverlay()).toBe(true);
		expect(b).toHaveBeenCalledTimes(1);
		expect(a).not.toHaveBeenCalled();
		expect(getOverlayStackSnapshot().map((h) => h.id)).toEqual(["a"]);

		expect(closeTopOverlay()).toBe(true);
		expect(a).toHaveBeenCalledTimes(1);
		expect(isAnyOverlayOpen()).toBe(false);
		expect(closeTopOverlay()).toBe(false);
	});

	it("re-push moves an id to the top", () => {
		pushOverlay({ id: "a", close: () => {} });
		pushOverlay({ id: "b", close: () => {} });
		pushOverlay({ id: "a", close: () => {} });

		expect(getOverlayStackSnapshot().map((h) => h.id)).toEqual(["b", "a"]);
	});

	it("closeOverlayById targets a specific layer", () => {
		const a = vi.fn();
		const b = vi.fn();
		pushOverlay({ id: "a", close: a });
		pushOverlay({ id: "b", close: b });

		expect(closeOverlayById("a")).toBe(true);
		expect(a).toHaveBeenCalledTimes(1);
		expect(b).not.toHaveBeenCalled();
		expect(getOverlayStackSnapshot().map((h) => h.id)).toEqual(["b"]);
	});

	it("non-modal overlays count toward isAnyOverlayOpen but not isAnyModalOverlayOpen", () => {
		const modal = vi.fn();
		const docked = vi.fn();
		pushOverlay({ id: "modal", close: modal });
		pushOverlay({ id: "docked", close: docked, modal: false });

		expect(isAnyOverlayOpen()).toBe(true);
		expect(isAnyModalOverlayOpen()).toBe(true);

		expect(closeTopOverlay()).toBe(true);
		expect(docked).toHaveBeenCalledTimes(1);
		expect(modal).not.toHaveBeenCalled();
		expect(isAnyOverlayOpen()).toBe(true);
		expect(isAnyModalOverlayOpen()).toBe(true);

		expect(closeTopOverlay()).toBe(true);
		expect(modal).toHaveBeenCalledTimes(1);
		expect(isAnyOverlayOpen()).toBe(false);
		expect(isAnyModalOverlayOpen()).toBe(false);
	});

	it("defaults modal to true when omitted", () => {
		pushOverlay({ id: "default", close: () => {} });
		expect(isAnyModalOverlayOpen()).toBe(true);
		closeTopOverlay();
	});
});

describe("overlay-stack modal gating", () => {
	it("non-modal surfaces do not count for modal gating", () => {
		pushOverlay({ id: "agent-ask-user", close: () => {}, modal: false });

		expect(isAnyOverlayOpen()).toBe(true);
		expect(isAnyModalOverlayOpen()).toBe(false);
	});

	it("default (modal) overlays count for modal gating", () => {
		pushOverlay({ id: "settings", close: () => {} });

		expect(isAnyModalOverlayOpen()).toBe(true);
	});

	it("closeTopOverlay still dismisses non-modal surfaces (Esc / ⌘W)", () => {
		const close = vi.fn();
		pushOverlay({ id: "agent-ask-user", close, modal: false });

		expect(closeTopOverlay()).toBe(true);
		expect(close).toHaveBeenCalledTimes(1);
		expect(isAnyOverlayOpen()).toBe(false);
	});

	it("modal gating reflects mixed stacks", () => {
		pushOverlay({ id: "agent-ask-user", close: () => {}, modal: false });
		pushOverlay({ id: "paper-search", close: () => {} });
		expect(isAnyModalOverlayOpen()).toBe(true);

		// Close the modal one; non-modal remains → gating clears.
		closeOverlayById("paper-search");
		expect(isAnyOverlayOpen()).toBe(true);
		expect(isAnyModalOverlayOpen()).toBe(false);
	});
});

describe("overlay-stack priority and veto", () => {
	it("orders bands by priority while keeping LIFO inside each band", () => {
		const order: string[] = [];
		pushOverlay({
			id: "sheet",
			priority: OVERLAY_PRIORITY.overlay,
			close: () => {
				order.push("sheet");
			},
		});
		pushOverlay({
			id: "reader",
			priority: OVERLAY_PRIORITY.page,
			close: () => {
				order.push("reader");
			},
		});
		pushOverlay({
			id: "notes",
			priority: OVERLAY_PRIORITY.subpage,
			close: () => {
				order.push("notes");
			},
		});
		pushOverlay({
			id: "tab",
			priority: OVERLAY_PRIORITY.tab,
			close: () => {
				order.push("tab");
			},
		});
		pushOverlay({
			id: "search",
			priority: OVERLAY_PRIORITY.rootState,
			close: () => {
				order.push("search");
			},
		});
		pushOverlay({
			id: "menu",
			priority: OVERLAY_PRIORITY.overlay,
			close: () => {
				order.push("menu");
			},
		});
		pushOverlay({
			id: "find",
			priority: OVERLAY_PRIORITY.control,
			close: () => {
				order.push("find");
			},
		});

		expect(getOverlayStackSnapshot().map((h) => h.id)).toEqual([
			"search",
			"tab",
			"reader",
			"notes",
			"find",
			"sheet",
			"menu",
		]);

		while (closeTopOverlay()) {
			// drain
		}
		expect(order).toEqual([
			"menu",
			"sheet",
			"find",
			"notes",
			"reader",
			"tab",
			"search",
		]);
	});

	it("keeps the top overlay on the stack when close() returns false", () => {
		let blocked = true;
		const underlying = vi.fn();
		const top = vi.fn(() => {
			if (blocked) return false;
		});
		pushOverlay({
			id: "reader",
			priority: OVERLAY_PRIORITY.page,
			close: underlying,
		});
		pushOverlay({
			id: "sidebar",
			priority: OVERLAY_PRIORITY.overlay,
			close: top,
		});

		expect(closeTopOverlay()).toBe(true);
		expect(top).toHaveBeenCalledTimes(1);
		expect(underlying).not.toHaveBeenCalled();
		expect(getOverlayStackSnapshot().map((h) => h.id)).toEqual([
			"reader",
			"sidebar",
		]);

		blocked = false;
		expect(closeTopOverlay()).toBe(true);
		expect(top).toHaveBeenCalledTimes(2);
		expect(getOverlayStackSnapshot().map((h) => h.id)).toEqual(["reader"]);
	});

	it("preserves a re-registered handle with the same id during close()", () => {
		const replacement = vi.fn();
		pushOverlay({
			id: "same",
			close: () => {
				pushOverlay({ id: "same", close: replacement });
			},
		});

		expect(closeTopOverlay()).toBe(true);
		expect(getOverlayStackSnapshot().map((h) => h.id)).toEqual(["same"]);
		expect(closeTopOverlay()).toBe(true);
		expect(replacement).toHaveBeenCalledTimes(1);
		expect(isAnyOverlayOpen()).toBe(false);
	});
});
