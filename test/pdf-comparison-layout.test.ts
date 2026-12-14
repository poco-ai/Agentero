// @vitest-environment happy-dom

import { createDockview, type DockviewApi } from "dockview";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { translationCompanionAnchor } from "@/components/workspace/dock-layout";
import {
	pdfComparisonDirection,
	settlePdfComparisons,
} from "@/lib/workspace/pdf-comparison-layout";
import type { DocTab } from "@/lib/workspace/tabs";
import { translationSplitPlacement } from "@/lib/workspace/tabs/translation-split";

let root: HTMLDivElement;
let api: DockviewApi;

function sourceForPanel(panelId: string): string | null {
	return panelId === "translation" ? "source" : null;
}

function addPair(width: number, direction: "below" | "right" = "below") {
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
		position: { referencePanel: source, direction },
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

describe("translationCompanionAnchor", () => {
	const translationTab = (id: string): DocTab =>
		({ id, pane: "translation" }) as DocTab;

	function addSourceWithCompanion(direction: "right" | "below") {
		const source = api.addPanel({
			id: "source-a",
			component: "doc",
			title: "Source A",
		});
		api.addPanel({
			id: "translation-a",
			component: "doc",
			title: "Translation A",
			position: { referencePanel: source, direction },
		});
		api.addPanel({
			id: "source-b",
			component: "doc",
			title: "Source B",
			position: { referencePanel: source, direction: "within" },
		});
	}

	it("finds the existing right comparison column for another paper", () => {
		api.layout(1600, 800, true);
		addSourceWithCompanion("right");
		const tabs = [translationTab("translation-a")];
		expect(translationCompanionAnchor(api, tabs, "source-b", "right")).toBe(
			"translation-a",
		);
		expect(
			translationCompanionAnchor(api, tabs, "source-b", "below"),
		).toBeNull();
	});

	it("finds the existing stacked comparison row for another paper", () => {
		api.layout(420, 800, true);
		addSourceWithCompanion("below");
		const tabs = [translationTab("translation-a")];
		expect(translationCompanionAnchor(api, tabs, "source-b", "below")).toBe(
			"translation-a",
		);
		expect(
			translationCompanionAnchor(api, tabs, "source-b", "right"),
		).toBeNull();
	});
});

describe("settlePdfComparisons", () => {
	it("keeps a stacked pair stacked when the reading column grows", () => {
		// 上下对照 chosen while the column was narrow: widening the reading
		// area (e.g. shrinking a notes pane beside it) must not flip the
		// comparison to left-right without a user gesture.
		const { source, translation } = addPair(420);
		expect(source.api.group.api.width).toBe(420);
		expect(translation.api.group.api.height).toBe(400);

		api.layout(900, 800, true);
		expect(settlePdfComparisons(api, sourceForPanel)).toBe(0);
		expect(translation.api.group.api.width).toBe(900);
		expect(translation.api.group.api.height).toBe(400);
		expect(translation.api.group.api.height + source.api.group.api.height).toBe(
			800,
		);
	});

	it("re-stacks a side-by-side pair that has grown too narrow", () => {
		const { source, translation } = addPair(900, "right");
		// The pair opens side-by-side at a readable width...
		expect(translation.api.group.api.height).toBe(800);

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
