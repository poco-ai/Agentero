// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CardFieldsConfigurator,
	LibraryCardView,
	useCardBackFields,
} from "@/components/library/library-card-view";
import { buildPaperRow } from "@/components/library/library-row-utils";
import {
	type CustomProperty,
	customPropertiesStore,
} from "@/lib/paper/custom-properties-store";
import * as external from "@/lib/platform/open-external";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }),
}));
vi.mock("@/hooks/use-in-view", () => ({ useInView: () => true }));

const mk = (id: string, custom_props?: Record<string, string>) =>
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
		custom_props,
		has_pdf: false,
	});

const stage: CustomProperty = {
	id: "p_stage",
	name: "Stage",
	type: "select",
	orderIndex: 0,
	options: [
		{ id: "o1", name: "Core Read", color: "blue" },
		{ id: "o2", name: "Later", color: "green" },
	],
	createdAt: "t",
	updatedAt: "t",
};

const note: CustomProperty = {
	id: "p_note",
	name: "Note",
	type: "text",
	orderIndex: 1,
	options: [],
	createdAt: "t",
	updatedAt: "t",
};

const repo: CustomProperty = {
	id: "p_repo",
	name: "Repo",
	type: "text",
	orderIndex: 2,
	options: [],
	createdAt: "t",
	updatedAt: "t",
};

function find<T extends HTMLElement = HTMLElement>(
	scope: ParentNode,
	selector: string,
) {
	const result = scope.querySelector<T>(selector);
	if (!result) throw Error(`Missing ${selector}`);
	return result;
}

const click = async (scope: ParentNode, selector: string) =>
	act(async () => find(scope, selector).click());

const openExternalUrl = vi.spyOn(external, "openExternalUrl");

const drag = {
	didJustDrag: () => false,
	dropTarget: null,
	isDraggingPaper: false,
	onPaperDragStart: vi.fn(),
	onFolderDragStart: vi.fn(),
	onPaperDragEnd: vi.fn(),
	dropTargetProps: vi.fn(),
};
const onToggleFinished = vi.fn();

function Harness({
	rows,
	vaultPath,
	showBacks = false,
	flipSeq = 0,
	drag,
	onPaperClick,
}: {
	rows: ReturnType<typeof mk>[];
	vaultPath: string | null;
	showBacks?: boolean;
	flipSeq?: number;
	drag: typeof drag;
	onPaperClick: ReturnType<typeof vi.fn>;
}) {
	const fields = useCardBackFields(vaultPath);
	return createElement(
		"div",
		null,
		createElement(CardFieldsConfigurator, { fields }),
		createElement(LibraryCardView, {
			folders: [],
			rows,
			vaultPath,
			visible: true,
			selectedProperties: fields.selectedProperties,
			showBacks: fields.enabled && showBacks,
			flipSeq,
			selectedKeys: new Set(),
			drag,
			onSelect: vi.fn(),
			onToggleFinished,
			onPaperClick,
		}),
	);
}

describe("LibraryCardView multi-column 3D flip", () => {
	let el: HTMLDivElement;
	let root: Root;
	const onPaperClick = vi.fn();

	beforeEach(() => {
		localStorage.clear();
		customPropertiesStore.setState({
			properties: [stage, note, repo],
			loading: false,
			loadedVault: "/test",
		});
		openExternalUrl.mockReset();
		onPaperClick.mockReset();
		onToggleFinished.mockReset();
		drag.onPaperDragStart.mockReset();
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

	const renderHarness = async (opts?: {
		rows?: ReturnType<typeof mk>[];
		vaultPath?: string | null;
		showBacks?: boolean;
		flipSeq?: number;
	}) => {
		const rows = opts?.rows ?? [
			mk("filled", {
				p_stage: "o1",
				p_note: "First line\nSecond line",
				p_repo: "https://github.com/poco-ai/Agentero",
			}),
			mk("empty"),
		];
		await act(async () =>
			root.render(
				createElement(Harness, {
					rows,
					vaultPath: opts?.vaultPath === undefined ? "/test" : opts.vaultPath,
					showBacks: opts?.showBacks ?? false,
					flipSeq: opts?.flipSeq ?? 0,
					drag,
					onPaperClick,
				}),
			),
		);
		return [...el.querySelectorAll<HTMLLIElement>("li[data-library-paper]")];
	};

	const openConfigurator = async () => {
		await click(el, "[data-card-fields-trigger]");
	};

	const toggleField = async (name: string) => {
		const option = [
			...document.body.querySelectorAll<HTMLButtonElement>(
				"[data-card-field-option]",
			),
		].find((btn) => btn.textContent?.trim() === name);
		if (!option) throw Error(`Missing field checkbox ${name}`);
		await act(async () => option.click());
	};

	it("starts closed by default and hides the configurator when no custom properties exist", async () => {
		const cards = await renderHarness();
		// Configurator exists when properties exist, but flip buttons stay hidden until columns are selected.
		expect(el.querySelector("[data-card-fields-trigger]")).not.toBeNull();
		expect(cards[0].querySelector("[data-card-flip]")).toBeNull();
		expect(cards[0].querySelector("[data-card-back]")).toBeNull();

		await act(async () =>
			customPropertiesStore.setState({
				properties: [],
				loading: false,
				loadedVault: "/test",
			}),
		);
		expect(el.querySelector("[data-card-fields-trigger]")).toBeNull();
	});

	it("persists per-vault multi-column selection, hides empty fields, and prunes deleted properties", async () => {
		await renderHarness();
		await openConfigurator();
		await toggleField("Stage");
		await toggleField("Note");
		await toggleField("Repo");

		const cards = [
			...el.querySelectorAll<HTMLLIElement>("li[data-library-paper]"),
		];
		const [filledCard, emptyCard] = cards;

		// Front flip button appears at bottom-right once fields are selected.
		const frontFlip = find(filledCard, "[data-card-front] [data-card-flip]");
		await act(async () => frontFlip.click());

		expect(filledCard.hasAttribute("data-flipped")).toBe(true);
		expect(filledCard.hasAttribute("draggable")).toBe(false);
		expect(onPaperClick).not.toHaveBeenCalled();

		await click(
			filledCard,
			'button[aria-label^="papersLibrary.progressMarkRead"]',
		);
		expect(onToggleFinished).toHaveBeenCalledWith(
			expect.objectContaining({ id: "filled" }),
			true,
		);
		expect(filledCard.hasAttribute("data-flipped")).toBe(true);
		expect(onPaperClick).not.toHaveBeenCalled();

		// Compact select field lives in <dl>, block text fields below.
		const dl = find(filledCard, "[data-card-back] dl");
		expect(dl.querySelector("button")).toBeNull();
		expect(dl.textContent).toContain("Stage");
		expect(dl.textContent).toContain("Core Read");

		const back = find(filledCard, "[data-card-back]");
		expect(
			back.querySelector("input,textarea,[contenteditable=true]"),
		).toBeNull();

		expect(back.textContent).toContain("First line\nSecond line");

		// Standalone URL opens externally without opening the paper.
		const linkBtn = [...back.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("github.com/poco-ai/Agentero"),
		);
		expect(linkBtn).toBeDefined();
		await act(async () => linkBtn?.click());
		expect(openExternalUrl).toHaveBeenCalledWith(
			"https://github.com/poco-ai/Agentero",
		);
		expect(onPaperClick).not.toHaveBeenCalled();

		// Empty card hides all empty fields and shows the empty state.
		const emptyFlip = find(emptyCard, "[data-card-front] [data-card-flip]");
		await act(async () => emptyFlip.click());
		expect(find(emptyCard, "[data-card-back]").textContent).toContain(
			"papersLibrary.cardBackEmpty",
		);

		// Switching to another vault starts closed (isolated per vault).
		const otherCards = await renderHarness({ vaultPath: "/other" });
		expect(otherCards[0].querySelector("[data-card-flip]")).toBeNull();

		// Switching back restores persisted selection.
		const restoredCards = await renderHarness({ vaultPath: "/test" });
		expect(restoredCards[0].querySelector("[data-card-flip]")).not.toBeNull();

		// Deleting all selected properties automatically disables flip mode.
		await act(async () =>
			customPropertiesStore.setState({
				properties: [],
				loading: false,
				loadedVault: "/test",
			}),
		);
		expect(restoredCards[0].querySelector("[data-card-flip]")).toBeNull();
	});

	it("preserves mixed field order across drops, select-all and vault switches", async () => {
		const [card] = await renderHarness();
		await openConfigurator();
		await toggleField("Stage");
		await toggleField("Note");
		const options = () => [
			...document.querySelectorAll<HTMLButtonElement>(
				"[data-card-field-option]",
			),
		];
		const [first, second] = options();
		const dataTransfer = new DataTransfer();
		const send = (element: HTMLElement, type: string) =>
			act(async () => {
				const event = new DragEvent(type, {
					bubbles: true,
					cancelable: true,
					dataTransfer,
				});
				element.dispatchEvent(event);
				if (type === "dragover") expect(event.defaultPrevented).toBe(true);
			});
		await send(first, "dragstart");
		await send(second, "dragover");
		await send(second, "drop");
		await send(first, "dragend");
		expect(options()[0]).toBe(second);
		const selectAll = [...document.querySelectorAll("button")].find((b) =>
			b.textContent?.endsWith("cardFieldsSelectAll"),
		);
		if (!selectAll) throw Error("Missing select all");
		await act(async () => selectAll.click());
		const order = (card: HTMLElement) =>
			find(card, "[data-card-back-scroll]").textContent;
		expect(order(card)).toMatch(/Note.*Core Read.*Repo/s);
		const saved = order(card);
		await renderHarness({ vaultPath: "/other" });
		const [restored] = await renderHarness();
		expect(order(restored)).toBe(saved);
		await act(async () => {
			options()[1].dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "ArrowUp",
					altKey: true,
					bubbles: true,
				}),
			);
		});
		expect(order(restored)).toMatch(/Core Read.*Note.*Repo/s);
	});

	it("clearing the last field resets a manually flipped card", async () => {
		const [card] = await renderHarness();
		await openConfigurator();
		await toggleField("Note");
		await click(card, "[data-card-front] [data-card-flip]");
		expect(card.hasAttribute("data-flipped")).toBe(true);
		await toggleField("Note");
		expect(card.querySelector("[data-card-flip]")).toBeNull();
		await toggleField("Note");
		expect(card.hasAttribute("data-flipped")).toBe(false);
	});

	it("applies flip-all group actions over manual flips", async () => {
		await renderHarness();
		await openConfigurator();
		await toggleField("Note");

		const [card] = [
			...el.querySelectorAll<HTMLLIElement>("li[data-library-paper]"),
		];
		await click(card, "[data-card-front] [data-card-flip]");
		expect(el.querySelectorAll("[data-flipped]")).toHaveLength(1);

		await renderHarness({ showBacks: true, flipSeq: 1 });
		expect(el.querySelectorAll("[data-flipped]")).toHaveLength(2);

		await click(card, "[data-card-back] [data-card-flip]");
		expect(el.querySelectorAll("[data-flipped]")).toHaveLength(1);

		await renderHarness({ showBacks: false, flipSeq: 2 });
		expect(el.querySelectorAll("[data-flipped]")).toHaveLength(0);
	});
});
