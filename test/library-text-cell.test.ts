// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TextCell } from "@/components/library/text-cell";

const onCommit = vi.fn();
const saveProperty = vi.fn();
vi.mock("@/lib/paper/custom-properties-store", () => ({
	setPaperCustomProperty: (...args: unknown[]) => saveProperty(...args),
}));
vi.mock("@/lib/paper/library-store", () => ({
	setLibraryPaperRemark: (...args: unknown[]) => onCommit(...args),
}));
const notifyError = vi.fn();
vi.mock("@/lib/platform/notify", () => ({
	notifyError: (message: string) => notifyError(message),
}));
vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

let root: Root;
let container: HTMLDivElement;

function render(value: string | undefined) {
	return act(async () =>
		root.render(
			createElement(TextCell, {
				paperPath: "papers/x",
				property: null,
				value,
			}),
		),
	);
}

const input = () => container.querySelector("input");
const open = () => act(async () => container.querySelector("button")?.click());

function type(value: string) {
	const el = input();
	if (!el) throw Error("Missing input");
	el.value = value;
}

function key(name: string) {
	input()?.dispatchEvent(
		new KeyboardEvent("keydown", { key: name, bubbles: true }),
	);
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	onCommit.mockClear();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

describe("TextCell", () => {
	it("keeps existing line breaks on blur and saves custom text by property id", async () => {
		const property = {
			id: "note",
			name: "Note",
			type: "text" as const,
			orderIndex: 0,
			options: [],
			createdAt: "",
			updatedAt: "",
		};
		await act(async () =>
			root.render(
				createElement(TextCell, {
					paperPath: "papers/x",
					property,
					value: "a\r\nb",
				}),
			),
		);
		const editor = () => {
			const el = container.querySelector("textarea");
			if (!el) throw Error("Missing textarea");
			return el;
		};
		await open();
		await act(async () => editor().blur());
		expect(saveProperty).not.toHaveBeenCalled();
		await open();
		editor().value = "new\ntext";
		await act(async () => editor().blur());
		expect(saveProperty).toHaveBeenCalledWith("papers/x", "note", "new\ntext");
	});
	it("commits the trimmed text on Enter and closes the editor", async () => {
		await render(undefined);
		await open();
		expect(input()).not.toBeNull();

		await act(async () => {
			type("  see §3  ");
			key("Enter");
		});
		expect(onCommit).toHaveBeenCalledWith("papers/x", "see §3", "");
		expect(input()).toBeNull();
	});

	it("clears the value when the committed text is blank", async () => {
		await render("old");
		await open();
		await act(async () => {
			type("   ");
			key("Enter");
		});
		expect(onCommit).toHaveBeenCalledWith("papers/x", null, "old");
	});

	it("reverts on Escape and skips the write when nothing changed", async () => {
		await render("keep me");
		await open();
		await act(async () => {
			type("discard");
			key("Escape");
		});
		expect(onCommit).not.toHaveBeenCalled();
		expect(container.textContent).toContain("keep me");

		// Reopening and pressing Enter without an edit is also a no-op.
		await open();
		await act(async () => key("Enter"));
		expect(onCommit).not.toHaveBeenCalled();
	});
	it("blocks multiline paste and keeps the original value across refreshes", async () => {
		await render("old");
		await open();
		await render("new");
		const event = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "clipboardData", {
			value: { getData: () => "a\nb" },
		});
		input()?.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(true);
		expect(notifyError).toHaveBeenCalled();
		await act(async () => {
			type("edited");
			key("Enter");
		});
		expect(onCommit).toHaveBeenCalledWith("papers/x", "edited", "old");
	});
});
