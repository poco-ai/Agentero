// @vitest-environment happy-dom

import { MotionConfig } from "motion/react";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SelectionMenu } from "@/components/viewer/pdf/cards/selection-menu";
import { HIGHLIGHT_COLORS } from "@/lib/pdf/highlight/palette";

vi.mock("react-i18next", () => ({
	initReactI18next: { type: "3rdParty", init: () => undefined },
	useTranslation: () => ({ t: (key: string) => key }),
}));
let root: Root;
let container: HTMLDivElement;
let host: HTMLDivElement;
const onHighlight = vi.fn();
const onNote = vi.fn();

async function render(showMenu: boolean) {
	await act(() =>
		root.render(
			createElement(
				MotionConfig,
				{ isStatic: true },
				showMenu
					? createElement(SelectionMenu, {
							screen: { x: 500, y: 200 },
							onHighlight,
							onNote,
							onAsk: vi.fn(),
							onAddToChat: vi.fn(),
							onTranslate: vi.fn(),
							showHighlight: true,
						})
					: null,
			),
		),
	);
}

async function press(key: string, init: KeyboardEventInit = {}) {
	const event = new KeyboardEvent("keydown", {
		key,
		bubbles: true,
		cancelable: true,
		...init,
	});
	await act(() => host.dispatchEvent(event));
	return event.defaultPrevented;
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.clearAllMocks();
	localStorage.clear();
	container = document.createElement("div");
	host = document.createElement("div");
	host.setAttribute("data-pdf-viewport", "");
	document.body.append(container, host);
	root = createRoot(container);
});

afterEach(async () => {
	await act(() => root.unmount());
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

it("selects every color without hovering", async () => {
	await render(true);
	const palette = container.querySelector("fieldset");
	expect(palette?.style.width).toBe("56px");
	for (const key of ["1", "2", "3", "4", "5"])
		expect(await press(key)).toBe(true);
	expect(onHighlight.mock.calls.map(([color]) => color)).toEqual(
		HIGHLIGHT_COLORS,
	);
	expect(palette?.style.width).toBe("56px");
	expect(await press("n")).toBe(true);
	expect(onNote).toHaveBeenCalledOnce();
});

async function rightClickSwatch(color: string) {
	const swatch =
		container.querySelectorAll<HTMLButtonElement>("fieldset button")[
			HIGHLIGHT_COLORS.indexOf(color as (typeof HIGHLIGHT_COLORS)[number])
		];
	if (!swatch) throw new Error(`Missing ${color} swatch`);
	await act(() =>
		swatch.dispatchEvent(
			new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
		),
	);
}

it("right-click flips only the swatch it targets", async () => {
	await render(true);
	await rightClickSwatch(HIGHLIGHT_COLORS[2]);
	expect(await press("1")).toBe(true);
	expect(onHighlight).toHaveBeenLastCalledWith(
		HIGHLIGHT_COLORS[0],
		"highlight",
	);
	expect(await press("3")).toBe(true);
	expect(onHighlight).toHaveBeenLastCalledWith(
		HIGHLIGHT_COLORS[2],
		"underline",
	);
});

it("remembers each swatch's shape across selection menus", async () => {
	await render(true);
	await rightClickSwatch(HIGHLIGHT_COLORS[1]);
	await render(false);
	await render(true);
	expect(await press("3")).toBe(true);
	expect(onHighlight).toHaveBeenLastCalledWith(
		HIGHLIGHT_COLORS[2],
		"highlight",
	);
	expect(await press("2")).toBe(true);
	expect(onHighlight).toHaveBeenLastCalledWith(
		HIGHLIGHT_COLORS[1],
		"underline",
	);
});

it("forces underline with the Option+digit prefix without changing the swatch shape", async () => {
	await render(true);
	// macOS composes ⌥1 into "¡"; the physical code still identifies the key.
	expect(await press("¡", { code: "Digit1", altKey: true })).toBe(true);
	expect(onHighlight).toHaveBeenCalledExactlyOnceWith(
		HIGHLIGHT_COLORS[0],
		"underline",
	);
	// Notes follow the forced shape.
	expect(await press("n")).toBe(true);
	expect(onNote).toHaveBeenLastCalledWith("underline");
	// Bare digits keep the swatch's remembered shape.
	expect(await press("1")).toBe(true);
	expect(onHighlight).toHaveBeenLastCalledWith(
		HIGHLIGHT_COLORS[0],
		"highlight",
	);
});

it("keeps the Option+digit underline independent of a right-clicked swatch", async () => {
	await render(true);
	await rightClickSwatch(HIGHLIGHT_COLORS[1]);
	// Windows/Linux keep the digit as event.key under Alt.
	expect(await press("2", { code: "Digit2", altKey: true })).toBe(true);
	expect(onHighlight).toHaveBeenLastCalledWith(
		HIGHLIGHT_COLORS[1],
		"underline",
	);
	expect(await press("2")).toBe(true);
	expect(onHighlight).toHaveBeenLastCalledWith(
		HIGHLIGHT_COLORS[1],
		"underline",
	);
});
