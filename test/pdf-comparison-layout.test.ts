// @vitest-environment happy-dom

import { createDockview, type DockviewApi } from "dockview";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	pdfComparisonDirection,
	settlePdfComparisons,
} from "@/lib/workspace/pdf-comparison-layout";
import { translationSplitPlacement } from "@/lib/workspace/tabs/translation-split";

let root: HTMLDivElement;
let api: DockviewApi;

function sourceForPanel(panelId: string): string | null {
	return panelId === "translation" ? "source" : null;
}

function addPair(width: number) {
	api.layout(width, 800, true);
	const source = api.addPanel({
		id: "source",
		component: "doc",
		title: "Source",
	});
	const translation = api.addPanel({
		id: "translation",
		component: "doc",
		title: "Translation",
		position: { referencePanel: source, direction: "below" },
	});
	return { source, translation };
}

beforeEach(() => {
	root = document.createElement("div");
	document.body.append(root);
	api = createDockview(root, {
		createComponent: () => ({
			element: document.createElement("div"),
			init() {},
		}),
	});
});

afterEach(() => {
	api.dispose();
	root.remove();
});

describe("pdfComparisonDirection", () => {
	it("stacks below 48rem and splits right at the threshold", () => {
		expect(pdfComparisonDirection(767, 16)).toBe("below");
		expect(pdfComparisonDirection(768, 16)).toBe("right");
	});

	it("uses the settled panel width when a comparison opens", () => {
		expect(translationSplitPlacement("source", [], 420).direction).toBe(
			"below",
		);
		expect(translationSplitPlacement("source", [], 900).direction).toBe(
			"right",
		);
	});
});

describe("settlePdfComparisons", () => {
	it("reorients both ways from the settled width", () => {
		const { source, translation } = addPair(420);
		expect(source.api.group.api.width).toBe(420);
		expect(translation.api.group.api.height).toBe(400);

		api.layout(900, 800, true);
		expect(settlePdfComparisons(api, sourceForPanel)).toBe(1);
		expect(translation.api.group.api.width).toBe(450);
		expect(translation.api.group.api.height).toBe(800);
		expect(translation.api.group.api.height).toBe(source.api.group.api.height);

		api.layout(420, 800, true);
		expect(settlePdfComparisons(api, sourceForPanel)).toBe(1);
		expect(translation.api.group.api.width).toBe(420);
		expect(translation.api.group.api.height).toBe(400);
		expect(translation.api.group.api.height + source.api.group.api.height).toBe(
			800,
		);
	});

	it("leaves a comparison group that also holds another tab in place", () => {
		addPair(420);
		api.addPanel({
			id: "notes",
			component: "doc",
			title: "Notes",
			position: {
				referencePanel: api.getPanel("translation"),
				direction: "within",
			},
		});
		const translation = api.getPanel("translation");
		if (!translation) throw new Error("Translation panel missing");
		const group = translation.api.group;
		const height = group.api.height;

		api.layout(900, 800, true);
		expect(settlePdfComparisons(api, sourceForPanel)).toBe(0);
		expect(group.api.height).toBe(height);
	});
});
