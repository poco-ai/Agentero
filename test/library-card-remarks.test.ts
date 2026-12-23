// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryCardView } from "@/components/library/library-card-view";
import { buildPaperRow } from "@/components/library/library-row-utils";
import type { CustomProperty } from "@/lib/paper/custom-properties-store";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }),
}));
vi.mock("@/hooks/use-in-view", () => ({ useInView: () => false }));

const mk = (
	id: string,
	extra?: string,
	custom_props?: Record<string, string>,
) =>
	buildPaperRow({
		path: `papers/${id}`,
		id,
		type: "arxiv",
		title: id,
		authors: [],
		tags: [],
		status: "completed",
		is_read: false,
		added_at: "",
		updated_at: "",
		extra,
		custom_props,
		has_pdf: false,
	});

const stage: CustomProperty = {
	id: "p_stage",
	name: "Stage",
	type: "select",
	orderIndex: 0,
	options: [{ id: "o1", name: "Core Read" }],
	createdAt: "t",
	updatedAt: "t",
};

describe("LibraryCardView flip", () => {
	let el: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		el = document.createElement("div");
		document.body.append(el);
		root = createRoot(el);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		el.remove();
		vi.unstubAllGlobals();
	});

	it("flips without opening/dragging, resolves select options, and resets when empty", async () => {
		const onPaperClick = vi.fn();
		const rows = [
			mk("has", "remark: hello: world", { p_stage: "o1" }),
			mk("empty"),
		];
		const drag = {
			didJustDrag: () => false,
			dropTarget: null,
			isDraggingPaper: false,
			onPaperDragStart: vi.fn(),
			onPaperDragEnd: vi.fn(),
			dropTargetProps: vi.fn(),
		};
		const show = (backProp: CustomProperty | null) =>
			act(async () =>
				root.render(
					createElement(LibraryCardView, {
						folders: [],
						rows,
						vaultPath: null,
						visible: true,
						selectedKeys: new Set(),
						backProp,
						drag,
						onSelect: vi.fn(),
						onPaperClick,
					}),
				),
			);

		await show(null);
		const cards = el.querySelectorAll<HTMLLIElement>("li[data-library-paper]");
		const card = cards[0];
		const flip = card.querySelector<HTMLButtonElement>("[data-card-flip]");
		const back = card.querySelector<HTMLElement>("[data-card-back-scroll]");
		if (!flip || !back) throw new Error("Missing remark controls");
		expect(cards[1].querySelector("[data-card-flip]")).toBeNull();
		expect(card.getAttribute("draggable")).toBe("true");
		expect(flip.textContent).toBe("papersLibrary.colRemark");
		expect(back.tabIndex).toBe(-1);
		await act(async () => flip.click());
		expect(flip.getAttribute("aria-pressed")).toBe("true");
		expect(card.hasAttribute("draggable")).toBe(false);
		expect(back.tabIndex).toBe(0);
		expect(back.textContent).toBe("hello: world");
		await act(async () => back.click());
		back.dispatchEvent(new Event("dragstart", { bubbles: true }));
		expect(drag.onPaperDragStart).not.toHaveBeenCalled();
		expect(onPaperClick).not.toHaveBeenCalled();

		await act(async () => flip.click());
		expect(flip.getAttribute("aria-pressed")).toBe("false");
		expect(card.getAttribute("draggable")).toBe("true");
		await act(async () => flip.click());

		await show(stage);
		expect(flip.textContent).toBe("Stage");
		expect(card.querySelector("[data-card-back]")?.textContent).toBe(
			"Core Read",
		);
		expect(back.isConnected).toBe(false);
		await show({ ...stage, id: "p_empty" });
		expect(card.querySelector("[data-card-flip]")).toBeNull();
		expect(card.getAttribute("draggable")).toBe("true");
		await show(null);
		expect(card.hasAttribute("data-flipped")).toBe(false);
		await act(async () =>
			card.querySelector<HTMLButtonElement>("button[data-hint]")?.click(),
		);
		expect(onPaperClick).toHaveBeenCalledOnce();
	});
});
