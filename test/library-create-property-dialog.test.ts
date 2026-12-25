// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreatePropertyDialog } from "@/components/library/custom-property-dialogs";
import type { ExtraFieldSummary } from "@/lib/paper/custom-properties-store";

const createCustomProperty = vi.fn(async () => null);
const listVaultExtraFields = vi.fn(
	async (): Promise<ExtraFieldSummary[]> => [],
);

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/paper/custom-properties-store", () => ({
	createCustomProperty: (...args: unknown[]) => createCustomProperty(...args),
	listVaultExtraFields: (...args: unknown[]) => listVaultExtraFields(...args),
	deleteCustomProperty: vi.fn(),
	updateCustomProperty: vi.fn(),
}));

let root: Root;
let container: HTMLDivElement;

const createLabel = "papersLibrary.customProperties.createOption";
const buttons = () => [...document.body.querySelectorAll("button")];
const byLabel = (label: string) =>
	buttons().find((b) => b.textContent?.trim() === label);

function setInputValue(value: string) {
	const el = document.body.querySelector("input") as HTMLInputElement;
	const setter = Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		"value",
	)?.set;
	setter?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function click(el: Element | undefined) {
	await act(async () => {
		el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

async function renderDialog() {
	await act(async () =>
		root.render(
			createElement(CreatePropertyDialog, {
				open: true,
				onOpenChange: () => {},
				vaultPath: "/vault",
			}),
		),
	);
}

beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	createCustomProperty.mockClear();
	listVaultExtraFields.mockReset().mockResolvedValue([]);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await renderDialog();
});

afterEach(async () => {
	await act(async () => root.unmount());
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

describe("CreatePropertyDialog", () => {
	it("defaults to Select", async () => {
		await act(async () => setInputValue("Priority"));
		await click(byLabel(createLabel));
		expect(createCustomProperty).toHaveBeenCalledWith(
			"Priority",
			"select",
			[],
			"/vault",
			undefined,
		);
	});

	it("creates a Text property when the Text type is picked and keeps the original UI without Extra fields", async () => {
		await act(async () => setInputValue("Lab Note"));
		await click(byLabel("papersLibrary.customProperties.typeText"));
		expect(
			document.body.querySelector("#create-property-extra-source"),
		).toBeNull();
		await click(byLabel(createLabel));
		expect(createCustomProperty).toHaveBeenCalledWith(
			"Lab Note",
			"text",
			[],
			"/vault",
			undefined,
		);
	});

	it("offers optional Extra field sources for Text properties with default empty and passes the chosen key", async () => {
		listVaultExtraFields.mockResolvedValue([
			{ key: "remark", paperCount: 4, duplicateCount: 1, sample: "核心结论" },
			{ key: "TL;DR", paperCount: 2, duplicateCount: 0, sample: "摘要内容" },
		]);
		await act(async () => setInputValue("简记"));
		await click(byLabel("papersLibrary.customProperties.typeText"));

		const trigger = document.body.querySelector<HTMLButtonElement>(
			"#create-property-extra-source",
		);
		expect(trigger).not.toBeNull();
		expect(trigger?.textContent).toContain(
			"papersLibrary.customProperties.extraSourceEmpty",
		);

		// Open the Radix select menu and choose the first Extra field.
		expect(document.body.textContent).not.toContain("核心结论");
		await act(async () => {
			trigger?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
			);
		});
		const options = [
			...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
		];
		expect(options.length).toBeGreaterThanOrEqual(3);
		await click(options[1]);
		expect(document.body.textContent).toContain("核心结论");
		expect(document.body.textContent).not.toContain("摘要内容");

		// One-time scope and duplicate warnings appear before creation.
		expect(document.body.textContent).toContain(
			"papersLibrary.customProperties.extraSourceHint",
		);
		expect(document.body.textContent).toContain(
			"papersLibrary.customProperties.extraSourceDuplicates",
		);

		await click(byLabel(createLabel));
		expect(createCustomProperty).toHaveBeenCalledWith(
			"简记",
			"text",
			[],
			"/vault",
			"remark",
		);
	});

	it("ignores composing Enter and repeated submissions while the write is pending", async () => {
		let finish!: () => void;
		createCustomProperty.mockImplementationOnce(
			() =>
				new Promise<null>((resolve) => {
					finish = () => resolve(null);
				}),
		);
		await act(async () => setInputValue("Note"));
		const input = document.body.querySelector("input") as HTMLInputElement;
		const enter = async (isComposing = false) =>
			act(async () => {
				input.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "Enter",
						bubbles: true,
						isComposing,
					}),
				);
			});
		await enter(true);
		expect(createCustomProperty).not.toHaveBeenCalled();
		await enter();
		await enter();
		expect(createCustomProperty).toHaveBeenCalledTimes(1);
		await act(async () => finish());
		expect(input.value).toBe("Note");
	});

	it("keeps Create disabled until a name is typed", async () => {
		expect(byLabel(createLabel)?.disabled).toBe(true);
		await act(async () => setInputValue("  "));
		expect(byLabel(createLabel)?.disabled).toBe(true);
		await act(async () => setInputValue("Name"));
		expect(byLabel(createLabel)?.disabled).toBe(false);
	});
});
