import { afterEach, describe, expect, it } from "vitest";
import {
	registerMarkdownSelectionLinesProvider,
	resolveMarkdownSelectionLinesForPath,
} from "@/lib/workspace/markdown-selection-lines-registry";
import { workspaceStore } from "@/lib/workspace/store";
import { resetViewHandleRegistry } from "@/lib/workspace/view-handle-registry";

describe("markdown-selection-lines-registry", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
		resetViewHandleRegistry();
		workspaceStore.setState({ activeTabId: null });
	});

	it("resolves by normalized path key (trim + rel normalize)", () => {
		cleanups.push(
			registerMarkdownSelectionLinesProvider("notes/a.md", {
				resolve: () => ({ lineFrom: 3, lineTo: 5 }),
			}),
		);
		expect(resolveMarkdownSelectionLinesForPath("notes/a.md")).toEqual({
			lineFrom: 3,
			lineTo: 5,
		});
		expect(resolveMarkdownSelectionLinesForPath(" notes/a.md ")).toEqual({
			lineFrom: 3,
			lineTo: 5,
		});
		expect(resolveMarkdownSelectionLinesForPath("./notes/a.md")).toEqual({
			lineFrom: 3,
			lineTo: 5,
		});
		expect(resolveMarkdownSelectionLinesForPath("notes/other.md")).toBeNull();
	});

	it("unregisters so later lookups miss", () => {
		const unregister = registerMarkdownSelectionLinesProvider("notes/b.md", {
			resolve: () => ({ lineFrom: 1, lineTo: 1 }),
		});
		expect(resolveMarkdownSelectionLinesForPath("notes/b.md")?.lineFrom).toBe(
			1,
		);
		unregister();
		expect(resolveMarkdownSelectionLinesForPath("notes/b.md")).toBeNull();
	});

	it("isolates split panes on the same path by viewId and prefers the active view", () => {
		const unregA = registerMarkdownSelectionLinesProvider(
			"notes/shared.md",
			{ resolve: () => ({ lineFrom: 10, lineTo: 12 }) },
			"tab-a",
		);
		const unregB = registerMarkdownSelectionLinesProvider(
			"notes/shared.md",
			{ resolve: () => ({ lineFrom: 40, lineTo: 42 }) },
			"tab-b",
		);
		cleanups.push(unregA, unregB);

		workspaceStore.setState({ activeTabId: "tab-b" });
		expect(resolveMarkdownSelectionLinesForPath("notes/shared.md")).toEqual({
			lineFrom: 40,
			lineTo: 42,
		});

		workspaceStore.setState({ activeTabId: "tab-a" });
		expect(resolveMarkdownSelectionLinesForPath("notes/shared.md")).toEqual({
			lineFrom: 10,
			lineTo: 12,
		});

		// Closing pane A must not clobber pane B.
		unregA();
		expect(resolveMarkdownSelectionLinesForPath("notes/shared.md")).toEqual({
			lineFrom: 40,
			lineTo: 42,
		});
	});
});
