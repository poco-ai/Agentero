// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryCardView } from "@/components/library/library-card-view";
import { buildPaperRow } from "@/components/library/library-row-utils";
import * as custom from "@/lib/paper/custom-properties-store";
import {
	type CustomProperty,
	customPropertiesStore,
} from "@/lib/paper/custom-properties-store";
import * as library from "@/lib/paper/library-store";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }),
}));
const inView = vi.hoisted(() => vi.fn(() => true));
vi.mock("@/hooks/use-in-view", () => ({ useInView: inView }));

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
	options: [
		{ id: "o1", name: "Core Read" },
		{ id: "o2", name: "Later" },
	],
	createdAt: "t",
	updatedAt: "t",
};

function find<T extends HTMLElement = HTMLElement>(
	card: Element,
	selector: string,
) {
	const result = card.querySelector<T>(selector);
	if (!result) throw Error(`Missing ${selector}`);
	return result;
}
const choose = async (card: Element, name: string) => {
	const trigger = find(card, '[aria-label="papersLibrary.cardBackField"]');
	await act(async () =>
		trigger.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
		),
	);

	const option = [
		...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
	].find((e) => e.textContent === name);
	if (!option) throw Error(`Missing field ${name}`);
	await act(async () => option.click());
};
const click = async (card: Element, selector: string) =>
	act(async () => find(card, selector).click());
const edit = '[aria-label="common:edit"]';
const flipButton = "[data-card-flip]";
const note = {
	...stage,
	id: "p_note",
	type: "text" as const,
	name: "Note",
	options: [],
};

const saveRemark = vi.spyOn(library, "setLibraryPaperRemark");
const saveProperty = vi.spyOn(custom, "setPaperCustomProperty");
describe("LibraryCardView flip", () => {
	let el: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		inView.mockReturnValue(true);
		localStorage.clear();
		customPropertiesStore.setState({ properties: [stage, note] });
		saveRemark.mockReset().mockResolvedValue(undefined);
		saveProperty.mockReset().mockResolvedValue(true);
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

	const onPaperClick = vi.fn();
	const drag = {
		didJustDrag: () => false,
		dropTarget: null,
		isDraggingPaper: false,
		onPaperDragStart: vi.fn(),
		onPaperDragEnd: vi.fn(),
		dropTargetProps: vi.fn(),
	};
	const showCard = async (
		extra?: string,
		vaultPath: string | null = "/test",
		showBacks = false,
	) => {
		const rows = [mk("id", extra, { p_stage: "o1" }), mk("empty")];
		await act(async () =>
			root.render(
				createElement(LibraryCardView, {
					folders: [],
					rows,
					vaultPath,
					visible: true,
					showBacks,
					selectedKeys: new Set(),
					drag,
					onSelect: vi.fn(),
					onPaperClick,
				}),
			),
		);
		return find(el, "[data-library-paper]");
	};
	it("keeps the side and an active editor when scrolling away", async () => {
		const card = await showCard("remark: note");
		await click(card, flipButton);
		inView.mockReturnValue(false);
		await showCard("remark: note");
		expect(card.querySelector(flipButton)).toBeNull();
		inView.mockReturnValue(true);
		await showCard("remark: note");
		expect(card.hasAttribute("data-flipped")).toBe(true);
		await click(card, edit);
		const input = find<HTMLInputElement>(card, "input");
		input.value = "updated";
		inView.mockReturnValue(false);
		await showCard("remark: note");
		expect(input.isConnected).toBe(true);
		await act(async () => input.blur());
		expect(saveRemark).toHaveBeenCalledWith("papers/id", "updated", "note");
	});
	it("applies the next group action even to manually flipped cards", async () => {
		const card = await showCard();
		await click(card, flipButton);
		await showCard(undefined, "/test", true);
		expect(el.querySelectorAll("[data-flipped]")).toHaveLength(2);
		await click(card, flipButton);
		expect(el.querySelectorAll("[data-flipped]")).toHaveLength(1);
		await showCard();
		expect(el.querySelectorAll("[data-flipped]")).toHaveLength(0);
	});
	it("flips without opening or dragging and edits the selected option", async () => {
		await showCard("remark: hello: world");
		const cards = el.querySelectorAll<HTMLLIElement>("li[data-library-paper]");
		const card = cards[0];
		const flip = find(card, flipButton);
		const back = find(card, "[data-card-back-scroll]");
		expect(cards[1].querySelector("[data-card-flip]")).not.toBeNull();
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

		await choose(card, "Stage");
		expect(flip.textContent).toBe("Stage");
		expect(cards[1].querySelector(flipButton)?.textContent).toBe("Stage");
		expect(card.querySelector("[data-card-back]")?.textContent).toBe(
			"Core Read",
		);
		expect(back.isConnected).toBe(false);
		await click(card, edit);
		const option = [
			...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
		].find((e) => e.textContent === "Later");
		if (!option) throw Error("Missing select option");
		await act(async () => option.click());
		expect(saveProperty).toHaveBeenCalledWith("papers/id", "p_stage", "o2");
		expect(onPaperClick).not.toHaveBeenCalled();
		await click(card, flipButton);
		await click(card, "button[data-hint]");
		expect(onPaperClick).toHaveBeenCalledOnce();
	});
	it("saves on blur with the initial remark and cancels on Escape", async () => {
		const card = await showCard();
		await click(card, flipButton);
		await click(card, edit);
		const input = find<HTMLInputElement>(card, "input");
		input.value = "new remark";
		await showCard("remark: external change");
		expect(
			find<HTMLButtonElement>(
				card,
				'[aria-label="papersLibrary.cardBackField"]',
			).disabled,
		).toBe(false);
		await act(async () => input.blur());
		expect(saveRemark).toHaveBeenCalledWith("papers/id", "new remark", "");
		expect(card.querySelector("input")).toBeNull();
		await click(card, edit);
		const again = find<HTMLInputElement>(card, "input");
		again.value = "discard";
		await act(async () =>
			again.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			),
		);
		expect(saveRemark).toHaveBeenCalledOnce();
	});
	it("saves multiline text only to the selected property and drops stale editors", async () => {
		const card = await showCard("remark: keep");
		await choose(card, "Note");
		await click(card, flipButton);
		await click(card, edit);
		const input = find<HTMLTextAreaElement>(card, "textarea");
		input.value = "first\nsecond";
		await act(async () =>
			input.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "Enter",
					ctrlKey: true,
					bubbles: true,
				}),
			),
		);
		expect(saveProperty).toHaveBeenCalledWith(
			"papers/id",
			"p_note",
			"first\nsecond",
		);
		await click(card, edit);
		await act(async () => customPropertiesStore.setState({ properties: [] }));
		expect(card.querySelector("textarea")).toBeNull();
		expect(card.querySelector("[data-card-back]")?.textContent).toBe("keep");
		expect(saveRemark).not.toHaveBeenCalled();
	});
	it("keeps a read-only back without a local vault", async () => {
		const card = await showCard("remark: read only", null);
		await click(card, flipButton);
		expect(card.querySelector(edit)).toBeNull();
	});
});
