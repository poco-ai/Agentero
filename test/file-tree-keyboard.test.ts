// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	FileTree,
	FileTreeFile,
	FileTreeFolderRow,
} from "@/components/sidebar/file-tree/file-tree-primitives";

(
	globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let selected: string[];
let expandedChanges: string[][];

function rows(): HTMLElement[] {
	return Array.from(container.querySelectorAll<HTMLElement>("[role=treeitem]"));
}

function press(key: string) {
	act(() => {
		document.activeElement?.dispatchEvent(
			new KeyboardEvent("keydown", { key, bubbles: true }),
		);
	});
}

describe("file tree arrow keys", () => {
	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		selected = [];
		expandedChanges = [];
		root = createRoot(container);
		act(() => {
			root.render(
				createElement(
					FileTree,
					{
						defaultExpanded: new Set(["docs"]),
						selectedPath: null,
						onSelect: (path: string) => selected.push(path),
						onExpandedChange: (next: Set<string>) =>
							expandedChanges.push([...next]),
					},
					createElement(FileTreeFolderRow, {
						key: "docs",
						path: "docs",
						name: "Docs",
					}),
					createElement(FileTreeFile, {
						key: "a",
						path: "docs/a.md",
						name: "A",
					}),
				),
			);
		});
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("moves the cursor with Up and Down without opening the row", () => {
		const [docs, file] = rows();
		docs.focus();
		press("ArrowDown");
		expect(document.activeElement).toBe(file);
		press("ArrowUp");
		expect(document.activeElement).toBe(docs);
		// Navigation is focus-only: selecting would open the file and recentre
		// the sidebar under the cursor.
		expect(selected).toEqual([]);
		// The cursor is painted with the hover material, not the selected row.
		expect(docs.hasAttribute("data-cursor")).toBe(true);
		expect(file.hasAttribute("data-cursor")).toBe(false);
	});

	it("enters the first child with ArrowRight and returns to the parent with ArrowLeft", () => {
		const [docs, file] = rows();
		docs.focus();
		press("ArrowRight");
		expect(document.activeElement).toBe(file);
		press("ArrowLeft");
		expect(document.activeElement).toBe(docs);
	});

	it("opens a leaf row with ArrowRight, like a single click", () => {
		const [, file] = rows();
		file.focus();
		press("ArrowRight");
		expect(selected).toEqual(["docs/a.md"]);
	});

	it("collapses with ArrowLeft and expands with ArrowRight instead of jumping rows", () => {
		const [docs] = rows();
		docs.focus();
		press("ArrowLeft");
		expect(expandedChanges).toEqual([[]]);
		expect(document.activeElement).toBe(docs);

		press("ArrowRight");
		expect(expandedChanges).toEqual([[], ["docs"]]);
		expect(document.activeElement).toBe(docs);
	});
});
