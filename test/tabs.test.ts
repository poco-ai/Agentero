import { beforeEach, describe, expect, it, vi } from "vitest";
import { readingColumnAnchors } from "@/components/workspace/dock-layout";
import { ZEN_VIRTUAL_PATH } from "@/lib/agent/zen-path";
import { REMOTE_ARXIV_PREFIX } from "@/lib/paper";
import * as paperApi from "@/lib/paper/api";
import { LIBRARY_VIRTUAL_PATH } from "@/lib/paper/api";
import { libraryStore, setLibraryPapers } from "@/lib/paper/library-store";
import type { PaperMetadata } from "@/lib/paper/types";
import * as tauri from "@/lib/platform/tauri";
import { toggleSidebar, uiStore } from "@/lib/shell/ui-store";
import { vaultStore } from "@/lib/vault/store";
import type { FileNode } from "@/lib/vault/types";
import {
	activatePaperWithNotes,
	closeTab,
	handleActivePanelChange,
	hydratePlaceholderTabs,
	openPath,
	openTab,
	openTabNotes,
	setNotesSplit,
	switchPaperNote,
	syncUpdatedPaperTabs,
} from "@/lib/workspace/actions";
import {
	type DockHandle,
	registerDockHandle,
} from "@/lib/workspace/dock-registry";
import { paperNotePaths } from "@/lib/workspace/paper-notes";
import { paperMetaChange } from "@/lib/workspace/papers/actions";
import { getTabs, setActiveTabId, setTabs } from "@/lib/workspace/store";
import {
	createNotesSplitPane,
	createPlaceholderTab,
	createTranslationSplitPane,
	type DocTab,
	extractTabsFromLayout,
	findCanonicalTab,
	findNotesPaneForPaper,
	findNotesPaneForReplacement,
	findTranslationPaneForPaper,
	insertPlaceholderTab,
	loadPersistedTabs,
	loadWindowVaultLayout,
	panelPersistParams,
	paperReadingPlacements,
	patchFromTabResources,
	patchTab,
	persistedLayoutIsUnreadable,
	readingPairCloseIds,
	remapPathUnder,
	remapTabsUnderPath,
	removeTab,
	removeTabsUnderPath,
	savePersistedTabs,
	saveWorkspaceLayout,
	seedTabs,
	shouldWritePersistedLayout,
	syncTabSeedsForPath,
	type TabResources,
	tabHasNotesSplit,
	tabIdForPath,
	tabIsPaperNoteDocument,
	tabIsPaperNotes,
	tabNotesEligible,
	tabsAfterMovedView,
	workspaceLayoutStorageKey,
} from "@/lib/workspace/tabs";
import * as tabResources from "@/lib/workspace/tabs/resources";

function makeTab(path: string, overrides: Partial<DocTab> = {}): DocTab {
	return {
		...createPlaceholderTab(path, overrides.mode, overrides.id ?? path),
		...overrides,
	};
}

function makeResources(overrides: Partial<TabResources> = {}): TabResources {
	return {
		kind: "paper",
		title: "A Paper",
		mode: "pdf",
		paperMeta: null,
		pdfUrl: null,
		pdfBytes: null,
		htmlUrl: null,
		imageUrl: null,
		notesPath: "/vault/papers/a/NOTES.md",
		notesSeed: "",
		markdownSeed: "",
		loaded: true,
		...overrides,
	};
}

describe("createPlaceholderTab", () => {
	it("builds an unloaded file tab with an opaque id and the original path", () => {
		const tab = createPlaceholderTab("/vault/a.md", "pdf");
		expect(tab.id.startsWith("view-")).toBe(true);
		expect(tab.id).not.toBe("/vault/a.md");
		expect(tab.id).not.toBe(tabIdForPath("/vault/a.md"));
		expect(tab.path).toBe("/vault/a.md");
		expect(tab.kind).toBe("file");
		expect(tab.title).toBe("a.md");
		expect(tab.mode).toBe("pdf");
		expect(tab.loaded).toBe(false);
	});

	it("keeps JSON filenames intact", () => {
		expect(createPlaceholderTab("/vault/notes/config.json").title).toBe(
			"config.json",
		);
	});

	it("special-cases the Library virtual path", () => {
		const tab = createPlaceholderTab(LIBRARY_VIRTUAL_PATH);
		expect(tab.path).toBe(LIBRARY_VIRTUAL_PATH);
		expect(tab.id).toBe(LIBRARY_VIRTUAL_PATH);
		expect(tab.kind).toBe("library");
		expect(tab.title).toBe("Library");
		expect(tab.mode).toBe("markdown");
	});

	it("special-cases the Zen virtual path", () => {
		expect(tabIdForPath(ZEN_VIRTUAL_PATH)).toBe(ZEN_VIRTUAL_PATH);
		const tab = createPlaceholderTab(ZEN_VIRTUAL_PATH);
		expect(tab.path).toBe(ZEN_VIRTUAL_PATH);
		expect(tab.id).toBe(ZEN_VIRTUAL_PATH);
		expect(tab.kind).toBe("zen");
		expect(tab.mode).toBe("markdown");
		expect(tab.loaded).toBe(false);
	});

	it("keeps a restored path id and finds the canonical view, not the split", () => {
		const canonical = createPlaceholderTab("/vault/a.md", "markdown");
		const split = createPlaceholderTab(
			"/vault/a.md",
			"markdown",
			"/vault/a.md::pane-2",
		);
		expect(split.id).toBe("/vault/a.md::pane-2");
		expect(split.path).toBe("/vault/a.md");
		expect(split.pane).toBe("split");
		expect(findCanonicalTab([split, canonical], "/Vault/A.md")?.id).toBe(
			canonical.id,
		);
	});
});

it("restores a dotted paper folder only after the tree identifies its owner", async () => {
	const path = "/vault/papers/topic/2606.04046";
	const tab = makeTab(path, { mode: "pdf" });
	const previousVault = vaultStore.getState();
	const previousTabs = getTabs();
	vi.spyOn(tauri, "isTauri").mockReturnValue(true);
	const load = vi
		.spyOn(tabResources, "loadTabResources")
		.mockResolvedValue(makeResources({ notesPath: null }));
	try {
		vaultStore.setState({
			vaultPath: "/vault",
			tree: [],
			paperFolders: [],
			treeLoading: true,
		});
		setTabs([tab]);
		hydratePlaceholderTabs([tab.id]);
		expect(load).not.toHaveBeenCalled();

		vaultStore.setState({ treeLoading: false, paperFolders: [path] });
		hydratePlaceholderTabs([tab.id]);
		await vi.waitFor(() => expect(getTabs()[0]?.loaded).toBe(true));
		expect(load).toHaveBeenCalledExactlyOnceWith(path, "/vault", [], [path]);
	} finally {
		vi.restoreAllMocks();
		vaultStore.setState(previousVault);
		setTabs(previousTabs);
	}
});

describe("insertPlaceholderTab", () => {
	it("appends a new tab", () => {
		const { tabs, id, exists } = insertPlaceholderTab([], "/vault/a.md");
		expect(exists).toBe(false);
		expect(id.startsWith("view-")).toBe(true);
		expect(id).not.toBe("/vault/a.md");
		expect(tabs).toHaveLength(1);
		expect(tabs[0]?.path).toBe("/vault/a.md");
		expect(tabs[0]?.id).toBe(id);
	});

	it("dedupes by id and returns the original array", () => {
		const start = [makeTab("/vault/a.md")];
		const { tabs, exists } = insertPlaceholderTab(start, "/Vault/A.md");
		expect(exists).toBe(true);
		expect(tabs).toBe(start);
	});
});

describe("patchTab", () => {
	it("merges the patch into the matching tab only", () => {
		const start = [makeTab("/vault/a.md"), makeTab("/vault/b.md")];
		const next = patchTab(start, "/vault/a.md", { loaded: true, title: "A" });
		expect(next[0]?.loaded).toBe(true);
		expect(next[0]?.title).toBe("A");
		expect(next[1]?.loaded).toBe(false);
	});

	it("keeps array and tab identity for a no-op patch", () => {
		// DocView's memo compares `tab` by reference: a fresh object per
		// no-op patch re-rendered every pane's editor.
		const start = [makeTab("/vault/a.md", { notesDirty: true })];
		expect(patchTab(start, "/vault/a.md", { notesDirty: true })).toBe(start);
		expect(
			patchTab(start, "/vault/a.md", { navigationIntent: undefined }),
		).toBe(start);
	});
});

describe("patchFromTabResources", () => {
	const probeMissed = makeResources({ mode: "markdown", pdfBytes: null });

	it("keeps pdf mode for a paper tab when the PDF probe missed once", () => {
		// Restored / reopened placeholder: kind "file" until hydration resolves.
		const placeholder = makeTab("/vault/papers/a", { mode: "pdf" });
		const patch = patchFromTabResources(probeMissed, placeholder);
		expect(patch.mode).toBe("pdf");
		expect(patch.kind).toBe("paper");
		expect(patch.loaded).toBe(true);
		expect(patch.seedKey).toBe(1);
	});

	it("keeps pdf mode for an already-loaded paper tab on rehydrate", () => {
		const loadedPaper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			loaded: true,
		});
		expect(patchFromTabResources(probeMissed, loadedPaper).mode).toBe("pdf");
	});

	it("applies the loaded mode when the tab has no pdf intent to preserve", () => {
		const markdownTab = makeTab("/vault/papers/a", { mode: "markdown" });
		expect(patchFromTabResources(probeMissed, markdownTab).mode).toBe(
			"markdown",
		);
	});

	it("does not second-guess a non-markdown fallback (e.g. remote html)", () => {
		const placeholder = makeTab("/vault/papers/a", { mode: "pdf" });
		const htmlFallback = makeResources({
			mode: "html",
			htmlUrl: "https://arxiv.org/html/2508.05004",
		});
		expect(patchFromTabResources(htmlFallback, placeholder).mode).toBe("html");
	});

	it("keeps translation mode and copies pdf bytes when the paper path reloads", () => {
		const bytes = new Uint8Array([1, 2, 3]).buffer;
		const res = makeResources({
			mode: "pdf",
			pdfUrl: "blob:source",
			pdfBytes: bytes,
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const pane = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "translation",
			pane: "translation",
		});
		const patch = patchFromTabResources(res, pane);
		expect(patch.mode).toBe("translation");
		expect(patch.pdfUrl).toBeNull();
		expect(patch.pdfBytes).toBeInstanceOf(ArrayBuffer);
		expect(patch.pdfBytes).not.toBe(bytes);
		expect(patch.notesPath).toBe("/vault/papers/a/NOTES.md");
	});

	it("passes resource fields through", () => {
		const res = makeResources({
			title: "A Paper",
			notesPath: "/vault/papers/a/NOTES.md",
			notesSeed: "# Notes\n",
			markdownSeed: "",
		});
		const patch = patchFromTabResources(res, null);
		expect(patch.title).toBe("A Paper");
		expect(patch.notesPath).toBe("/vault/papers/a/NOTES.md");
		expect(patch.notesSeed).toBe("# Notes\n");
	});
});

describe("removeTab", () => {
	const start = [
		makeTab("/vault/a.md"),
		makeTab("/vault/b.md"),
		makeTab("/vault/c.md"),
	];

	it("removes by id without computing a neighbor active id", () => {
		const { tabs, removed } = removeTab(start, "/vault/b.md");
		expect(removed?.id).toBe("/vault/b.md");
		expect(tabs.map((t) => t.id)).toEqual(["/vault/a.md", "/vault/c.md"]);
	});

	it("returns empty tabs when the last panel is removed", () => {
		const { tabs, removed } = removeTab(
			[makeTab("/vault/a.md")],
			"/vault/a.md",
		);
		expect(removed?.id).toBe("/vault/a.md");
		expect(tabs).toHaveLength(0);
	});

	it("is a no-op for an unknown id", () => {
		const { tabs, removed } = removeTab(start, "/nope");
		expect(tabs).toBe(start);
		expect(removed).toBeNull();
	});
});

describe("removeTabsUnderPath", () => {
	it("removes tabs at or under the path but keeps Library", () => {
		const start = [
			makeTab(LIBRARY_VIRTUAL_PATH),
			makeTab("/vault/papers/x"),
			makeTab("/vault/papers/x/NOTES.md"),
			makeTab("/vault/other.md"),
		];
		const { tabs, removed } = removeTabsUnderPath(start, "/vault/papers/x");
		expect(tabs.map((t) => t.id)).toEqual([
			LIBRARY_VIRTUAL_PATH,
			"/vault/other.md",
		]);
		expect(removed).toHaveLength(2);
	});

	it("is a no-op when nothing matches", () => {
		const start = [makeTab("/vault/a.md")];
		const { tabs, removed } = removeTabsUnderPath(start, "/vault/z");
		expect(tabs).toBe(start);
		expect(removed).toHaveLength(0);
	});
});

describe("remapTabsUnderPath", () => {
	it("keeps moved tabs mounted and updates nested paths", () => {
		const start = [
			makeTab("/vault/papers/nlp/paper", {
				paperMeta: { path: "papers/nlp/paper" } as DocTab["paperMeta"],
				notesPath: "/vault/papers/nlp/paper/NOTES.md",
			}),
			makeTab("/vault/notes/other.md"),
		];
		const next = remapTabsUnderPath(
			start,
			"/vault/papers/nlp",
			"/vault/papers/archive/nlp",
			"papers/nlp",
			"papers/archive/nlp",
		);
		expect(next[0]?.id).toBe(start[0]?.id);
		expect(next[0]?.path).toBe("/vault/papers/archive/nlp/paper");
		expect(next[0]?.notesPath).toBe("/vault/papers/archive/nlp/paper/NOTES.md");
		expect(next[0]?.paperMeta?.path).toBe("papers/archive/nlp/paper");
		expect(next[1]).toBe(start[1]);
	});

	it("leaves unrelated and virtual paths unchanged", () => {
		expect(remapPathUnder(LIBRARY_VIRTUAL_PATH, "/vault/a", "/vault/b")).toBe(
			LIBRARY_VIRTUAL_PATH,
		);
		expect(remapPathUnder("/vault/c.md", "/vault/a", "/vault/b")).toBe(
			"/vault/c.md",
		);
	});

	it("keeps both view ids when a split file moves", () => {
		const canonical = makeTab("/vault/notes/a.md", { id: "view-a" });
		const split = makeTab("/vault/notes/a.md", { id: "view-b", pane: "split" });
		const next = remapTabsUnderPath(
			[canonical, split],
			"/vault/notes",
			"/vault/archive/notes",
			"notes",
			"archive/notes",
		);
		expect(next.map((tab) => tab.id)).toEqual(["view-a", "view-b"]);
		expect(next.map((tab) => tab.path)).toEqual([
			"/vault/archive/notes/a.md",
			"/vault/archive/notes/a.md",
		]);
		expect(next[1]?.pane).toBe("split");
		expect(findCanonicalTab(next, "/vault/archive/notes/a.md")?.id).toBe(
			"view-a",
		);
	});
});
describe("seedTabs", () => {
	it("notes reseed bumps notesKey and clears notesDirty", () => {
		const start = [
			makeTab("/vault/papers/x", { notesKey: 2, notesDirty: true }),
		];
		const next = seedTabs(start, "/vault/papers/x", "hello", "notes");
		expect(next[0]?.notesSeed).toBe("hello");
		expect(next[0]?.notesKey).toBe(3);
		expect(next[0]?.notesDirty).toBe(false);
	});

	it("markdown reseed bumps seedKey and clears markdownDirty", () => {
		const start = [makeTab("/vault/a.md", { seedKey: 5, markdownDirty: true })];
		const next = seedTabs(start, "/vault/a.md", "world", "markdown");
		expect(next[0]?.markdownSeed).toBe("world");
		expect(next[0]?.seedKey).toBe(6);
		expect(next[0]?.markdownDirty).toBe(false);
	});
});

describe("syncTabSeedsForPath", () => {
	it("updates notesSeed when the notes path matches", () => {
		const start = [
			makeTab("/vault/papers/x", { notesPath: "/vault/papers/x/NOTES.md" }),
		];
		const next = syncTabSeedsForPath(
			start,
			"/vault/papers/x/notes.md",
			"n",
			tabIdForPath("/vault/papers/x"),
		);
		expect(next[0]?.notesSeed).toBe("n");
	});

	it("updates markdownSeed when the tab path matches", () => {
		const start = [makeTab("/vault/a.md")];
		const next = syncTabSeedsForPath(
			start,
			"/VAULT/A.MD",
			"m",
			tabIdForPath("/vault/a.md"),
		);
		expect(next[0]?.markdownSeed).toBe("m");
	});
});

describe("extractTabsFromLayout", () => {
	it("reads path/mode from panel params and active from grid", () => {
		const layout = {
			grid: {
				root: {
					type: "leaf",
					data: {
						id: "g1",
						views: ["/vault/a.md", "/vault/b.md"],
						activeView: "/vault/b.md",
					},
				},
				height: 100,
				width: 100,
				orientation: "HORIZONTAL",
			},
			panels: {
				"/vault/a.md": {
					id: "/vault/a.md",
					params: {
						panelId: "/vault/a.md",
						path: "/vault/a.md",
						mode: "markdown",
					},
				},
				"/vault/b.md": {
					id: "/vault/b.md",
					params: { panelId: "/vault/b.md", path: "/vault/b.md", mode: "pdf" },
				},
			},
			activeGroup: "g1",
		};
		const extracted = extractTabsFromLayout(layout);
		expect(extracted.tabs).toEqual([
			{ id: "/vault/a.md", path: "/vault/a.md", mode: "markdown" },
			{ id: "/vault/b.md", path: "/vault/b.md", mode: "pdf" },
		]);
		expect(extracted.activeId).toBe("/vault/b.md");
	});

	it("preserves duplicate pane ids for the same path", () => {
		const layout = {
			grid: {
				root: {
					type: "branch",
					data: [
						{
							type: "leaf",
							data: {
								id: "g1",
								views: ["/vault/a.md"],
								activeView: "/vault/a.md",
							},
						},
						{
							type: "leaf",
							data: {
								id: "g2",
								views: ["/vault/a.md::pane-2"],
								activeView: "/vault/a.md::pane-2",
							},
						},
					],
				},
			},
			panels: {
				"/vault/a.md": {
					id: "/vault/a.md",
					params: {
						panelId: "/vault/a.md",
						path: "/vault/a.md",
						mode: "markdown",
					},
				},
				"/vault/a.md::pane-2": {
					id: "/vault/a.md::pane-2",
					params: {
						panelId: "/vault/a.md::pane-2",
						path: "/vault/a.md",
						mode: "markdown",
					},
				},
			},
			activeGroup: "g2",
		};
		const extracted = extractTabsFromLayout(layout);
		expect(extracted.tabs).toEqual([
			{ id: "/vault/a.md", path: "/vault/a.md", mode: "markdown" },
			{
				id: "/vault/a.md::pane-2",
				path: "/vault/a.md",
				mode: "markdown",
				pane: "split",
			},
		]);
		expect(extracted.activeId).toBe("/vault/a.md::pane-2");
	});

	it("falls back to panel id as path when params are missing", () => {
		const layout = {
			panels: {
				"/vault/x.md": { id: "/vault/x.md" },
			},
		};
		const extracted = extractTabsFromLayout(layout);
		expect(extracted.tabs).toEqual([
			{ id: "/vault/x.md", path: "/vault/x.md", mode: "markdown" },
		]);
	});

	it("keeps legacy split and translation ids and reads path from params or the id", () => {
		const extracted = extractTabsFromLayout({
			panels: {
				"/vault/a.md::pane-2": { id: "/vault/a.md::pane-2" },
				"/vault/a.md::translation": {
					id: "/vault/a.md::translation",
					params: {
						panelId: "/vault/a.md::translation",
						path: "/vault/papers/a",
						mode: "translation",
					},
				},
			},
		});
		expect(extracted.tabs).toEqual([
			{
				id: "/vault/a.md::pane-2",
				path: "/vault/a.md",
				mode: "markdown",
				pane: "split",
			},
			{
				id: "/vault/a.md::translation",
				path: "/vault/papers/a",
				mode: "translation",
				pane: "translation",
			},
		]);
	});

	it("does not treat an opaque view id as a filesystem path", () => {
		const extracted = extractTabsFromLayout({
			panels: {
				"view-abc": { id: "view-abc", params: { panelId: "view-abc" } },
			},
		});
		expect(extracted.tabs).toEqual([]);
	});

	it("carries persisted titles for restore before hydration (#410)", () => {
		const layout = {
			panels: {
				"/vault/papers/x": {
					id: "/vault/papers/x",
					params: {
						panelId: "/vault/papers/x",
						path: "/vault/papers/x",
						mode: "pdf",
						title: "Attention Is All You Need",
					},
				},
			},
		};
		const extracted = extractTabsFromLayout(layout);
		expect(extracted.tabs).toEqual([
			{
				id: "/vault/papers/x",
				path: "/vault/papers/x",
				mode: "pdf",
				title: "Attention Is All You Need",
			},
		]);
	});
});

describe("panelPersistParams", () => {
	it("round-trips the display title into layout params", () => {
		const tab = makeTab("/vault/papers/x", {
			kind: "paper",
			title: "Attention Is All You Need",
		});
		expect(panelPersistParams(tab)).toEqual({
			panelId: "/vault/papers/x",
			path: "/vault/papers/x",
			mode: "markdown",
			title: "Attention Is All You Need",
		});
	});

	it("round-trips live TeX pane state", () => {
		const tab = makeTab("/vault/thesis/main.pdf", {
			texLive: true,
			texRoot: "/vault/thesis/main.tex",
		});
		expect(panelPersistParams(tab)).toEqual({
			panelId: "/vault/thesis/main.pdf",
			path: "/vault/thesis/main.pdf",
			mode: "markdown",
			title: "main.pdf",
			texLive: true,
			texRoot: "/vault/thesis/main.tex",
		});

		const extracted = extractTabsFromLayout({
			panels: {
				"/vault/thesis/main.pdf": {
					id: "/vault/thesis/main.pdf",
					params: panelPersistParams(tab),
				},
			},
			grid: {
				root: {
					type: "leaf",
					data: {
						id: "g1",
						views: ["/vault/thesis/main.pdf"],
						activeView: "/vault/thesis/main.pdf",
					},
				},
			},
			activeGroup: "g1",
		});
		expect(extracted.tabs[0]).toMatchObject({
			path: "/vault/thesis/main.pdf",
			texLive: true,
			texRoot: "/vault/thesis/main.tex",
		});
	});
});

describe("tab session persistence", () => {
	beforeEach(() => {
		const store = new Map<string, string>();
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: (k: string) => store.get(k) ?? null,
				setItem: (k: string, v: string) => store.set(k, v),
				removeItem: (k: string) => store.delete(k),
			},
		});
		// Missing key clears the module-level unreadable flag between cases.
		loadPersistedTabs();
	});

	it("round-trips layout-only storage", () => {
		const layout = {
			grid: {
				root: {
					type: "leaf",
					data: {
						id: "g1",
						views: ["/vault/a.md", "/vault/b.md"],
						activeView: "/vault/b.md",
					},
				},
				height: 1,
				width: 1,
				orientation: "HORIZONTAL",
			},
			panels: {
				"/vault/a.md": {
					id: "/vault/a.md",
					params: {
						panelId: "/vault/a.md",
						path: "/vault/a.md",
						mode: "markdown",
					},
				},
				"/vault/b.md": {
					id: "/vault/b.md",
					params: { panelId: "/vault/b.md", path: "/vault/b.md", mode: "pdf" },
				},
			},
			activeGroup: "g1",
		};
		savePersistedTabs(layout);
		const loaded = loadPersistedTabs();
		expect(loaded?.layout).toEqual(layout);
		expect(loaded?.tabs).toEqual([
			{ id: "/vault/a.md", path: "/vault/a.md", mode: "markdown" },
			{ id: "/vault/b.md", path: "/vault/b.md", mode: "pdf" },
		]);
		expect(loaded?.activeId).toBe("/vault/b.md");
	});

	it("still loads legacy tabs[] + activeIndex without layout", () => {
		localStorage.setItem(
			"agentero-open-tabs",
			JSON.stringify({
				tabs: [
					{ path: "/vault/a.md", mode: "markdown" },
					{ path: "/vault/b.md", mode: "pdf" },
				],
				activeIndex: 1,
			}),
		);
		const loaded = loadPersistedTabs();
		expect(loaded?.tabs).toEqual([
			{ id: "/vault/a.md", path: "/vault/a.md", mode: "markdown" },
			{ id: "/vault/b.md", path: "/vault/b.md", mode: "pdf" },
		]);
		expect(loaded?.activeId).toBe("/vault/b.md");
		expect(loaded?.layout).toBeNull();
	});

	it("clears storage when layout is empty", () => {
		savePersistedTabs({
			panels: {
				"/vault/a.md": {
					id: "/vault/a.md",
					params: {
						panelId: "/vault/a.md",
						path: "/vault/a.md",
						mode: "markdown",
					},
				},
			},
		});
		savePersistedTabs(null);
		expect(loadPersistedTabs()).toBeNull();
		savePersistedTabs({ panels: {} });
		expect(loadPersistedTabs()).toBeNull();
	});

	it("keeps corrupt layout text and refuses a null writeback", () => {
		const corrupt = '{"panels": not-json';
		localStorage.setItem("agentero-open-tabs", corrupt);
		expect(loadPersistedTabs()).toBeNull();
		expect(persistedLayoutIsUnreadable()).toBe(true);
		expect(localStorage.getItem("agentero-open-tabs")).toBe(corrupt);
		expect(shouldWritePersistedLayout(null)).toBe(false);
		expect(shouldWritePersistedLayout({ panels: { "/vault/a.md": {} } })).toBe(
			true,
		);
	});

	it("copies unreadable layout text to the rollback key once", () => {
		const corrupt = '{"panels": not-json';
		localStorage.setItem("agentero-open-tabs", corrupt);
		expect(loadPersistedTabs()).toBeNull();

		savePersistedTabs({
			panels: {
				"/vault/a.md": {
					id: "/vault/a.md",
					params: {
						panelId: "/vault/a.md",
						path: "/vault/a.md",
						mode: "markdown",
					},
				},
			},
		});
		expect(localStorage.getItem("agentero-open-tabs.rollback")).toBe(corrupt);

		savePersistedTabs({
			panels: {
				"/vault/b.md": {
					id: "/vault/b.md",
					params: {
						panelId: "/vault/b.md",
						path: "/vault/b.md",
						mode: "pdf",
					},
				},
			},
		});
		expect(localStorage.getItem("agentero-open-tabs.rollback")).toBe(corrupt);
		expect(localStorage.getItem("agentero-open-tabs")).toContain("/vault/b.md");
	});

	it("does not drop a layout whose panels are only remote arXiv paths", () => {
		const remotePath = `${REMOTE_ARXIV_PREFIX}2401.00001`;
		const raw = JSON.stringify({
			layout: {
				panels: {
					[remotePath]: {
						id: remotePath,
						params: {
							panelId: remotePath,
							path: remotePath,
							mode: "pdf",
						},
					},
				},
			},
		});
		localStorage.setItem("agentero-open-tabs", raw);
		expect(loadPersistedTabs()).toBeNull();
		expect(persistedLayoutIsUnreadable()).toBe(true);
		expect(localStorage.getItem("agentero-open-tabs")).toBe(raw);
		expect(shouldWritePersistedLayout(null)).toBe(false);
	});

	it("still restores a usable layout that carries an unknown version", () => {
		localStorage.setItem(
			"agentero-open-tabs",
			JSON.stringify({
				version: 99,
				layout: {
					panels: {
						"/vault/a.md": {
							id: "/vault/a.md",
							params: {
								panelId: "/vault/a.md",
								path: "/vault/a.md",
								mode: "markdown",
							},
						},
					},
				},
			}),
		);
		const loaded = loadPersistedTabs();
		expect(loaded?.tabs).toEqual([
			{ id: "/vault/a.md", path: "/vault/a.md", mode: "markdown" },
		]);
		expect(persistedLayoutIsUnreadable()).toBe(false);
	});

	const scopedLayout = (path: string) => ({
		panels: {
			[path]: {
				id: path,
				params: { panelId: path, path, mode: "markdown" },
			},
		},
	});

	it("keeps workspace persistence scoped to the main window (secondary windows start empty)", () => {
		saveWorkspaceLayout("main", "/vault/a", scopedLayout("/vault/a.md"));
		saveWorkspaceLayout(
			"agentero-other",
			"/vault/a",
			scopedLayout("/vault/b.md"),
		);
		expect(loadWindowVaultLayout("main", "/vault/a", false)?.tabs).toEqual([
			{ id: "/vault/a.md", path: "/vault/a.md", mode: "markdown" },
		]);
		expect(
			loadWindowVaultLayout("agentero-other", "/vault/a", false),
		).toBeNull();
		expect(
			localStorage.getItem(
				workspaceLayoutStorageKey("agentero-other", "/vault/a"),
			),
		).toBeNull();
	});

	it("adopts the legacy global layout once, and only for the main window", () => {
		savePersistedTabs(scopedLayout("/vault/legacy.md"));
		const legacy = localStorage.getItem("agentero-open-tabs");
		const adopted = loadWindowVaultLayout("main", "/vault/a", false);
		expect(adopted?.tabs).toEqual([
			{ id: "/vault/legacy.md", path: "/vault/legacy.md", mode: "markdown" },
		]);
		expect(loadWindowVaultLayout("main", "/vault/b", false)).toBeNull();
		expect(
			loadWindowVaultLayout("agentero-other", "/vault/a", false),
		).toBeNull();
		expect(loadWindowVaultLayout("main", "/vault/a", true)).toBeNull();
		saveWorkspaceLayout("main", "/vault/a", scopedLayout("/vault/legacy.md"));
		expect(localStorage.getItem("agentero-open-tabs")).toBe(legacy);
		expect(localStorage.getItem("agentero-open-tabs.migrated")).toBe("1");
		expect(localStorage.getItem("agentero-open-tabs.rollback")).toBe(legacy);
		loadPersistedTabs();
		expect(loadWindowVaultLayout("main", "/vault/c", false)).toBeNull();
		expect(loadWindowVaultLayout("main", "/vault/a/", false)?.tabs).toEqual([
			{ id: "/vault/legacy.md", path: "/vault/legacy.md", mode: "markdown" },
		]);
	});

	it("does not replace a corrupt per-window layout with the legacy key", () => {
		const raw = "{";
		const key = workspaceLayoutStorageKey("main", "/vault/a");
		localStorage.setItem(key, raw);
		savePersistedTabs(scopedLayout("/vault/legacy.md"));
		expect(loadWindowVaultLayout("main", "/vault/a", false)).toBeNull();
		expect(persistedLayoutIsUnreadable()).toBe(true);
		expect(localStorage.getItem(key)).toBe(raw);
		expect(shouldWritePersistedLayout(null)).toBe(false);
		expect(shouldWritePersistedLayout({ panels: {} })).toBe(false);
		saveWorkspaceLayout("main", "/vault/a", { panels: {} });
		expect(localStorage.getItem(key)).toBe(raw);
		saveWorkspaceLayout("main", "/vault/a", scopedLayout("/vault/kept.md"));
		expect(persistedLayoutIsUnreadable()).toBe(false);
		saveWorkspaceLayout("main", "/vault/a", { panels: {} });
		expect(localStorage.getItem(key)).toBeNull();
	});
});

describe("flat workspace helpers", () => {
	it("createNotesSplitPane waits for its own notes load", () => {
		const tab = makeTab("/vault/p", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/p/NOTES.md",
			notesSeed: "# hi",
			paperMeta: { path: "p", title: "P" } as DocTab["paperMeta"],
		});
		const pane = createNotesSplitPane(tab);
		expect(pane).toMatchObject({ loaded: false, notesSeed: "" });
		expect(pane?.path).toBe("/vault/p/NOTES.md");
		expect(pane?.title).toBe("P");
	});

	it("createNotesSplitPane works even when catalog metadata is missing", () => {
		const tab = makeTab("/vault/p", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/p/NOTES.md",
			paperMeta: null,
		});
		const pane = createNotesSplitPane(tab);
		expect(pane).not.toBeNull();
		expect(pane?.paperMeta).toBeNull();
		expect(pane?.path).toBe("/vault/p/NOTES.md");
	});

	it("tabIsPaperNotes recognizes a paper root or NOTES.md without catalog metadata", () => {
		const notesTab = makeTab("/vault/p/NOTES.md", {
			mode: "markdown",
			notesPath: "/vault/p/NOTES.md",
			paperMeta: null,
		});
		expect(tabIsPaperNotes(notesTab)).toBe(true);

		const rootTab = makeTab("/vault/p", {
			mode: "markdown",
			notesPath: "/vault/p/NOTES.md",
			paperMeta: null,
		});
		expect(tabIsPaperNotes(rootTab)).toBe(true);
	});

	it("recognizes extra notes as reusable paper-note documents", () => {
		const extra = makeTab("/vault/papers/a/reading-notes.md", {
			kind: "file",
			mode: "markdown",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		expect(tabIsPaperNotes(extra)).toBe(false);
		expect(tabIsPaperNoteDocument(extra)).toBe(true);
		expect(
			tabIsPaperNoteDocument(
				makeTab("/vault/notes/free.md", { mode: "markdown" }),
			),
		).toBe(false);
	});

	it("treats a saved HTML snapshot in the paper folder as a note, not a body", () => {
		const notesPath = "/vault/papers/a/NOTES.md";
		const html = makeTab("/vault/papers/a/123.html", {
			mode: "html",
			notesPath,
			paperMeta: { path: "a", title: "A" } as DocTab["paperMeta"],
		});
		expect(tabIsPaperNoteDocument(html)).toBe(true);
		expect(tabIsPaperNotes(html)).toBe(false);
		// The HTML/PDF view switch belongs to the paper body only.
		expect(tabNotesEligible(html)).toBe(false);
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "html",
			notesPath,
		});
		expect(tabNotesEligible(paper)).toBe(true);
		expect(tabHasNotesSplit([paper, html], paper)).toBe(true);
	});

	it("picks the notes pane a newly opened note should replace", () => {
		const paperA = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const notesA = createNotesSplitPane(paperA);
		if (!notesA) throw new Error("Missing notes fixture");
		const extra = makeTab("/vault/papers/a/reading-notes.md", {
			kind: "file",
			mode: "markdown",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const plain = makeTab("/vault/notes/free.md", { mode: "markdown" });

		expect(
			findNotesPaneForReplacement([paperA, notesA, plain], paperA.id)?.id,
		).toBe(notesA.id);
		expect(
			findNotesPaneForReplacement([paperA, notesA, extra], extra.id)?.id,
		).toBe(extra.id);
		expect(findNotesPaneForReplacement([plain], plain.id)).toBeNull();
	});

	it("tabNotesEligible accepts a paper body that has notesPath even without catalog metadata", () => {
		const pdfBody = makeTab("/vault/p", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/p/NOTES.md",
			paperMeta: null,
		});
		expect(tabNotesEligible(pdfBody)).toBe(true);

		const plainPdf = makeTab("/vault/plain.pdf", {
			mode: "pdf",
			notesPath: null,
			paperMeta: null,
		});
		expect(tabNotesEligible(plainPdf)).toBe(false);
	});

	it("tabHasNotesSplit finds NOTES among open panels", () => {
		const paper = makeTab("/vault/p", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/p/NOTES.md",
			paperMeta: { path: "p", title: "P" } as DocTab["paperMeta"],
		});
		const notes = createNotesSplitPane(paper);
		expect(notes).not.toBeNull();
		if (!notes) return;
		expect(tabHasNotesSplit([paper], paper)).toBe(false);
		expect(tabHasNotesSplit([paper, notes], paper)).toBe(true);
	});

	it("treats an extra note filling the column as the paper's notes pane", () => {
		const notesPath = "/vault/papers/a/NOTES.md";
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath,
		});
		const extra = makeTab("/vault/papers/a/ideas.md", {
			mode: "markdown",
			notesPath,
			title: "ideas",
		});
		expect(tabHasNotesSplit([paper, extra], paper)).toBe(true);
		expect(findNotesPaneForPaper([paper, extra], notesPath)?.id).toBe(extra.id);
		expect(findNotesPaneForPaper([paper], notesPath)).toBeNull();
		// Closing the body still takes the replaced notes column with it.
		expect(readingPairCloseIds([paper, extra], paper.id)).toEqual([
			extra.id,
			paper.id,
		]);
	});

	it("opens a sibling note in the notes column it replaces", () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const notes = createNotesSplitPane(paper);
		if (!notes) throw new Error("Missing notes fixture");
		const reused = createNotesSplitPane(paper, "/vault/papers/a/ideas.md");
		expect(reused?.path).toBe("/vault/papers/a/ideas.md");
		expect(reused?.notesPath).toBe("/vault/papers/a/NOTES.md");
		expect(reused?.mode).toBe("markdown");
	});

	it("orders the paper's notes with the main note first", () => {
		const tree = [
			{
				id: "/vault/papers/a",
				name: "a",
				path: "/vault/papers/a",
				kind: "directory",
				children: [
					{
						id: "/vault/papers/a/PAPER.md",
						name: "PAPER.md",
						path: "/vault/papers/a/PAPER.md",
						kind: "file",
					},
					{
						id: "/vault/papers/a/zzz.md",
						name: "zzz.md",
						path: "/vault/papers/a/zzz.md",
						kind: "file",
					},
					{
						id: "/vault/papers/a/NOTES.md",
						name: "NOTES.md",
						path: "/vault/papers/a/NOTES.md",
						kind: "file",
					},
					{
						id: "/vault/papers/a/figure.png",
						name: "figure.png",
						path: "/vault/papers/a/figure.png",
						kind: "file",
					},
				],
			},
		] as FileNode[];
		expect(paperNotePaths("/vault/papers/a/NOTES.md", tree)).toEqual([
			"/vault/papers/a/NOTES.md",
			"/vault/papers/a/zzz.md",
		]);
	});

	it("paperReadingPlacements stacks NOTES into existing notes column only", () => {
		const paperA = makeTab("/vault/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/a/NOTES.md",
			paperMeta: { path: "a", title: "A" } as DocTab["paperMeta"],
		});
		const notesA = createNotesSplitPane(paperA);
		expect(notesA).not.toBeNull();
		if (!notesA) return;

		const place = paperReadingPlacements([paperA, notesA], {
			paperId: "paper-b",
			notesId: "notes-b",
		});
		// Paper body is free (active group / default) — not forced into paper column.
		expect(place.paper).toBeNull();
		expect(place.notes).toEqual({
			direction: "within",
			referencePanelId: notesA.id,
		});
	});

	it("paperReadingPlacements first paper uses right split for NOTES", () => {
		const place = paperReadingPlacements([], {
			paperId: "paper-a",
			notesId: "notes-a",
		});
		expect(place.paper).toBeNull();
		expect(place.notes).toEqual({
			direction: "right",
			referencePanelId: "paper-a",
		});
	});

	it("paperReadingPlacements pins paper left and NOTES right in two columns", () => {
		const place = paperReadingPlacements([], {
			paperId: "paper-b",
			notesId: "notes-b",
			columns: { leftAnchorId: "paper-a", rightAnchorId: "notes-a" },
		});
		expect(place.paper).toEqual({
			direction: "within",
			referencePanelId: "paper-a",
		});
		expect(place.notes).toEqual({
			direction: "within",
			referencePanelId: "notes-a",
		});
	});

	it("readingPairCloseIds pairs body→NOTES but not NOTES→body", () => {
		const paper = makeTab("/vault/p", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/p/NOTES.md",
			paperMeta: { path: "p", title: "P" } as DocTab["paperMeta"],
		});
		const notes = createNotesSplitPane(paper);
		expect(notes).not.toBeNull();
		if (!notes) return;
		const open = [paper, notes];
		expect(readingPairCloseIds(open, paper.id).sort()).toEqual(
			[paper.id, notes.id].sort(),
		);
		expect(readingPairCloseIds(open, notes.id)).toEqual([notes.id]);
		expect(readingPairCloseIds([paper], paper.id)).toEqual([paper.id]);
		expect(readingPairCloseIds([notes], notes.id)).toEqual([notes.id]);
		const splitBody = { ...paper, id: "view-split", pane: "split" as const };
		expect(readingPairCloseIds([splitBody, notes], splitBody.id)).toEqual([
			splitBody.id,
		]);
	});

	it("closes the comparison translation with the paper body but not the reverse", () => {
		const paper = makeTab("/vault/p", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/p/NOTES.md",
			paperMeta: { path: "p", title: "P" } as DocTab["paperMeta"],
		});
		const notes = createNotesSplitPane(paper);
		const translation = createTranslationSplitPane(paper);
		if (!notes || !translation) throw new Error("expected split panes");
		const open = [paper, notes, translation];
		expect(readingPairCloseIds(open, paper.id)).toEqual([
			translation.id,
			notes.id,
			paper.id,
		]);
		expect(readingPairCloseIds(open, translation.id)).toEqual([translation.id]);
		expect(readingPairCloseIds(open, notes.id)).toEqual([notes.id]);
		// A split copy of the body does not own the translation pane.
		const splitBody = { ...paper, id: "view-split", pane: "split" as const };
		expect(readingPairCloseIds([splitBody, translation], splitBody.id)).toEqual(
			[splitBody.id],
		);
	});

	it("moving a view removes only that id and leaves NOTES", () => {
		const paper = makeTab("/vault/p", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/p/NOTES.md",
			paperMeta: { path: "p", title: "P" } as DocTab["paperMeta"],
		});
		const notes = createNotesSplitPane(paper);
		expect(notes).not.toBeNull();
		if (!notes) return;
		const open = [paper, notes];
		expect(readingPairCloseIds(open, paper.id)).toContain(notes.id);
		expect(tabsAfterMovedView(open, paper.id).map((tab) => tab.id)).toEqual([
			notes.id,
		]);
		const splitBody = { ...paper, id: "view-split", pane: "split" as const };
		expect(
			tabsAfterMovedView([splitBody, notes, paper], splitBody.id).map(
				(tab) => tab.id,
			),
		).toEqual([notes.id, paper.id]);
	});

	it("closeTab never closes the resident Library tab", () => {
		const library = makeTab(LIBRARY_VIRTUAL_PATH);
		const paper = makeTab("/vault/p", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/p/NOTES.md",
			paperMeta: { path: "p", title: "P" } as DocTab["paperMeta"],
		});
		setTabs([library, paper]);
		closeTab(library.id);
		expect(getTabs().map((t) => t.id)).toEqual([
			LIBRARY_VIRTUAL_PATH,
			paper.id,
		]);
		closeTab(paper.id);
		expect(getTabs().map((t) => t.id)).toEqual([LIBRARY_VIRTUAL_PATH]);
	});

	it("syncUpdatedPaperTabs updates paper and notes tab titles and metadata", () => {
		const vault = "/vault";
		const paperTab = makeTab("/vault/papers/test-paper", {
			kind: "paper",
			title: "Old Paper Title",
			mode: "pdf",
			notesPath: "/vault/papers/test-paper/NOTES.md",
			paperMeta: {
				id: "paper-1",
				path: "papers/test-paper",
				title: "Old Paper Title",
			} as DocTab["paperMeta"],
		});
		const notesTab = makeTab("/vault/papers/test-paper/NOTES.md", {
			kind: "file",
			title: "Notes",
			mode: "markdown",
			notesPath: "/vault/papers/test-paper/NOTES.md",
			paperMeta: {
				id: "paper-1",
				path: "papers/test-paper",
				title: "Old Paper Title",
			} as DocTab["paperMeta"],
		});
		const otherTab = makeTab("/vault/notes/todo.md", {
			kind: "file",
			title: "todo.md",
			mode: "markdown",
		});

		setTabs([paperTab, notesTab, otherTab]);

		syncUpdatedPaperTabs(
			vault,
			"papers/test-paper",
			{
				...paperTab.paperMeta,
				title: "Brand New Paper Title",
				year: 2026,
			} as PaperMetadata,
			"paper-1",
		);

		const updated = getTabs();
		const updatedPaper = updated.find((t) => t.id === paperTab.id);
		const updatedNotes = updated.find((t) => t.id === notesTab.id);
		const updatedOther = updated.find((t) => t.id === otherTab.id);

		expect(updatedPaper?.title).toBe("Brand New Paper Title");
		expect(updatedPaper?.paperMeta?.title).toBe("Brand New Paper Title");
		expect(updatedPaper?.paperMeta?.year).toBe(2026);

		expect(updatedNotes?.title).toBe("Brand New Paper Title");
		expect(updatedNotes?.paperMeta?.title).toBe("Brand New Paper Title");
		expect(updatedNotes?.paperMeta?.year).toBe(2026);

		expect(updatedOther?.title).toBe("todo.md");
	});

	it("clears omitted metadata fields from the library and open paper/notes tabs after saving", async () => {
		const updated: PaperMetadata = {
			id: "paper-1",
			path: "papers/test-paper",
			type: "pdf",
			title: "Paper",
			authors: [],
			tags: [],
			status: "completed",
			is_read: false,
			added_at: "2026-10-23T00:00:00.000Z",
			updated_at: "2026-10-23T00:01:00.000Z",
		};
		const previous = {
			...updated,
			updated_at: updated.added_at,
			openreview_url: "https://openreview.net/forum?id=old",
			code_repo: "https://github.com/old/repo",
		};
		vaultStore.setState({ vaultPath: "/vault" });
		setLibraryPapers([{ ...previous, has_pdf: true }]);
		const paper = makeTab("/vault/papers/test-paper", {
			kind: "paper",
			mode: "pdf",
			paperMeta: previous,
			notesPath: "/vault/papers/test-paper/NOTES.md",
		});
		const notes = createNotesSplitPane(paper);
		if (!notes) throw new Error("Missing notes fixture");
		setTabs([paper, notes]);
		const save = vi
			.spyOn(paperApi, "updatePaperMeta")
			.mockResolvedValue(updated);
		try {
			const result = await paperMetaChange(previous, {
				openreviewUrl: "",
				codeRepo: "",
			});
			expect(result).toEqual(updated);
			expect(libraryStore.getState().papers).toEqual([
				{ ...updated, has_pdf: true },
			]);
			expect(
				libraryStore.getState().paperMetaByRelPath.get(updated.path)
					?.openreview_url,
			).toBeUndefined();
			for (const tab of getTabs()) {
				expect(tab.paperMeta).toEqual(updated);
			}
		} finally {
			save.mockRestore();
		}
	});
});

describe("Notes layout actions", () => {
	it("openPath replaces the open notes pane instead of adding a tab", async () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const notes = createNotesSplitPane(paper);
		if (!notes) throw new Error("Missing notes fixture");
		const nextNotesPath = "/vault/papers/b/NOTES.md";
		const handle = {
			openPanel: vi.fn(),
			remapPanel: vi.fn(),
			activatePanel: vi.fn(),
			canActivatePanel: vi.fn(() => true),
			readingColumns: vi.fn(() => null),
		};
		registerDockHandle(handle as unknown as DockHandle);
		const load = vi.spyOn(tabResources, "loadTabResources").mockResolvedValue(
			makeResources({
				kind: "file",
				mode: "markdown",
				notesPath: nextNotesPath,
				notesSeed: "# B",
			}),
		);
		try {
			setTabs([paper, notes]);
			setActiveTabId(paper.id);
			openPath(nextNotesPath);

			expect(handle.openPanel).not.toHaveBeenCalled();
			expect(handle.remapPanel).toHaveBeenCalledOnce();
			const replacement = handle.remapPanel.mock.calls[0]?.[1] as DocTab;
			expect(replacement.path).toBe(nextNotesPath);
			expect(replacement.id.startsWith("view-")).toBe(true);
			expect(replacement.id).not.toBe(notes.id);
			expect(replacement.id).not.toBe(tabIdForPath(nextNotesPath));
			expect(handle.activatePanel).toHaveBeenCalledWith(replacement.id);
			expect(getTabs().map((t) => t.id)).not.toContain(notes.id);
			expect(getTabs().map((t) => t.id)).toContain(replacement.id);
			await vi.waitFor(() =>
				expect(getTabs().find((t) => t.id === replacement.id)?.loaded).toBe(
					true,
				),
			);
			expect(load).toHaveBeenCalledOnce();
		} finally {
			registerDockHandle(null);
			vi.restoreAllMocks();
		}
	});

	it("switchPaperNote replaces the notes column in place", async () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const notes = createNotesSplitPane(paper);
		if (!notes) throw new Error("Missing notes fixture");
		const handle = {
			openPanel: vi.fn(),
			remapPanel: vi.fn(),
			activatePanel: vi.fn(),
			canActivatePanel: vi.fn(() => true),
			readingColumns: vi.fn(() => null),
		};
		registerDockHandle(handle as unknown as DockHandle);
		vi.spyOn(tabResources, "loadTabResources").mockResolvedValue(
			makeResources({ kind: "file", mode: "markdown" }),
		);
		try {
			setTabs([paper, notes]);
			setActiveTabId(notes.id);
			switchPaperNote(notes.id, "/vault/papers/a/ideas.md");

			expect(handle.openPanel).not.toHaveBeenCalled();
			expect(handle.remapPanel).toHaveBeenCalledOnce();
			const replacement = handle.remapPanel.mock.calls[0]?.[1] as DocTab;
			expect(replacement.path).toBe("/vault/papers/a/ideas.md");
			expect(getTabs().map((t) => t.id)).not.toContain(notes.id);
			await vi.waitFor(() =>
				expect(getTabs().find((t) => t.id === replacement.id)?.loaded).toBe(
					true,
				),
			);
			// The replaced pane keeps belonging to the paper once it loads.
			expect(getTabs().find((t) => t.id === replacement.id)?.notesPath).toBe(
				"/vault/papers/a/NOTES.md",
			);
		} finally {
			registerDockHandle(null);
			vi.restoreAllMocks();
		}
	});

	it("preserves an existing split and remembers/restores it across close and reopen", () => {
		const paper = makeTab("/vault/p", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/p/NOTES.md",
		});
		const notes = createNotesSplitPane(paper);
		if (!notes) throw new Error("Missing notes fixture");
		const handle = {
			openPanel: vi.fn(),
			removePanel: vi.fn(),
			rememberNotesSplitWidth: vi.fn(),
			restoreNotesSplitWidth: vi.fn(),
			readingColumns: vi.fn(() => null),
		};
		registerDockHandle(handle as unknown as DockHandle);
		try {
			setTabs([paper, notes]);
			setActiveTabId(paper.id);
			setNotesSplit(true, { preserveLayoutMode: true });
			expect(handle.openPanel).not.toHaveBeenCalled();
			expect(handle.restoreNotesSplitWidth).not.toHaveBeenCalled();
			setNotesSplit(false, { preserveLayoutMode: true });
			expect(handle.rememberNotesSplitWidth).toHaveBeenCalledWith(
				paper.id,
				notes.id,
			);
			setActiveTabId(paper.id);
			setNotesSplit(true, { preserveLayoutMode: true });
			expect(handle.openPanel).toHaveBeenCalled();
			const reopened = handle.openPanel.mock.calls.at(-1)?.[0] as DocTab;
			expect(reopened.path).toBe(notes.path);
			expect(reopened.id.startsWith("view-")).toBe(true);
			expect(reopened.id).not.toBe(notes.id);
			expect(handle.restoreNotesSplitWidth).toHaveBeenCalledWith(
				paper.id,
				reopened.id,
			);
		} finally {
			registerDockHandle(null);
		}
	});

	it("opens a new paper left and its NOTES right in a two-column layout", async () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const notes = createNotesSplitPane(paper);
		if (!notes) throw new Error("Missing notes fixture");
		const nextPaperPath = "/vault/papers/b";
		const nextNotesPath = "/vault/papers/b/NOTES.md";
		const handle = {
			openPanel: vi.fn(),
			activatePanel: vi.fn(),
			canActivatePanel: vi.fn(() => true),
			readingColumns: vi.fn(() => ({
				leftAnchorId: paper.id,
				rightAnchorId: notes.id,
			})),
		};
		registerDockHandle(handle as unknown as DockHandle);
		const load = vi.spyOn(tabResources, "loadTabResources").mockResolvedValue(
			makeResources({
				kind: "paper",
				mode: "pdf",
				notesPath: nextNotesPath,
			}),
		);
		try {
			setTabs([paper, notes]);
			setActiveTabId(notes.id);
			openTab(nextPaperPath, { preferMode: "pdf", forceNotes: true });

			expect(handle.openPanel).toHaveBeenNthCalledWith(
				1,
				expect.objectContaining({ path: nextPaperPath }),
				{ direction: "within", referencePanelId: paper.id },
			);
			await vi.waitFor(() => expect(handle.openPanel).toHaveBeenCalledTimes(2));
			expect(handle.openPanel).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({ path: nextNotesPath }),
				{ direction: "within", referencePanelId: notes.id },
			);
			const openedNotes = handle.openPanel.mock.calls[1]?.[0] as DocTab;
			expect(openedNotes.id.startsWith("view-")).toBe(true);
			expect(openedNotes.id).not.toBe(tabIdForPath(nextNotesPath));
			expect(load).toHaveBeenCalledOnce();
		} finally {
			registerDockHandle(null);
			vi.restoreAllMocks();
		}
	});

	it("resolves readingColumnAnchors when maximized using cached columns", () => {
		const mockApi = {
			hasMaximizedGroup: () => true,
			groups: [
				{
					api: {
						location: { type: "grid" },
						boundingBox: { width: 1000, height: 800, top: 0, left: 0 },
					},
					panels: [{ id: "paper-a" }],
				},
				{
					api: {
						location: { type: "grid" },
						boundingBox: { width: 0, height: 800, top: 0, left: 500 },
					},
					panels: [{ id: "notes-a" }],
				},
			],
		};
		const cached = { leftAnchorId: "paper-a", rightAnchorId: "notes-a" };
		const resolved = readingColumnAnchors(mockApi as never, cached);
		expect(resolved).toEqual({
			leftAnchorId: "paper-a",
			rightAnchorId: "notes-a",
		});
	});

	it("treats the comparison translation as the right reading column", () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const translation = createTranslationSplitPane(paper);
		if (!translation) throw new Error("Missing translation fixture");
		const group = (panels: { id: string }[], left: number) => ({
			api: {
				location: { type: "grid" },
				boundingBox: { width: 450, height: 800, top: 0, left },
			},
			panels,
		});
		const mockApi = {
			hasMaximizedGroup: () => false,
			groups: [
				group([{ id: paper.id }], 0),
				group([{ id: translation.id }], 450),
			],
		};
		expect(
			readingColumnAnchors(mockApi as never, null, [paper, translation]),
		).toEqual({
			leftAnchorId: paper.id,
			rightAnchorId: translation.id,
		});
	});

	it("syncs companion notes with skipSetGroupActive in reading mode without un-maximizing", () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const notes = createNotesSplitPane(paper);
		if (!notes) throw new Error("Missing notes fixture");
		const handle = {
			activatePanel: vi.fn(),
			isMaximizedPanel: vi.fn(() => true),
			maximizeActivePanel: vi.fn(() => true),
			exitMaximizedPanel: vi.fn(),
		};
		registerDockHandle(handle as unknown as DockHandle);
		uiStore.setState({ layoutMode: "reading" });
		try {
			setTabs([paper, notes]);
			activatePaperWithNotes(paper);
			expect(handle.activatePanel).toHaveBeenNthCalledWith(1, notes.id, {
				skipSetGroupActive: true,
			});
			expect(handle.activatePanel).toHaveBeenNthCalledWith(2, paper.id);
			expect(handle.exitMaximizedPanel).not.toHaveBeenCalled();
		} finally {
			registerDockHandle(null);
			uiStore.setState({ layoutMode: "custom" });
		}
	});

	it("shows the comparison translation when its paper body becomes active", () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const translation = createTranslationSplitPane(paper);
		const notes = createNotesSplitPane(paper);
		if (!translation || !notes) throw new Error("Missing companion fixtures");
		const handle = {
			activatePanel: vi.fn(),
			isMaximizedPanel: vi.fn(() => false),
			maximizeActivePanel: vi.fn(() => true),
		};
		registerDockHandle(handle as unknown as DockHandle);
		try {
			setTabs([paper, translation, notes]);
			handleActivePanelChange(paper.id);
			expect(handle.activatePanel).toHaveBeenNthCalledWith(1, translation.id, {
				skipSetGroupActive: true,
				skipIfSameGroupAs: paper.id,
			});
			expect(handle.activatePanel).toHaveBeenNthCalledWith(2, notes.id, {
				skipSetGroupActive: true,
				skipIfSameGroupAs: translation.id,
			});
		} finally {
			registerDockHandle(null);
		}
	});

	it("shows the source paper when its comparison translation becomes active", () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const translation = createTranslationSplitPane(paper);
		if (!translation) throw new Error("Missing translation fixture");
		const handle = {
			activatePanel: vi.fn(),
			isMaximizedPanel: vi.fn(() => false),
		};
		registerDockHandle(handle as unknown as DockHandle);
		try {
			setTabs([paper, translation]);
			handleActivePanelChange(translation.id);
			expect(handle.activatePanel).toHaveBeenCalledExactlyOnceWith(paper.id, {
				skipSetGroupActive: true,
				skipIfSameGroupAs: translation.id,
			});
		} finally {
			registerDockHandle(null);
		}
	});

	it("titles and pairs an attachment PDF translation pane independently from the main paper", () => {
		const mainPaper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			title: "Main Paper Title",
			paperMeta: {
				path: "papers/a",
				title: "Main Paper Title",
			} as DocTab["paperMeta"],
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const attachment = makeTab(
			"/vault/papers/a/attachments/Supplementary_Experiments.pdf",
			{
				kind: "paper",
				mode: "pdf",
				title: "Supplementary_Experiments.pdf",
				sourcePdfKey: "attachments/Supplementary_Experiments.pdf",
				paperMeta: {
					path: "papers/a",
					title: "Main Paper Title",
				} as DocTab["paperMeta"],
				notesPath: "/vault/papers/a/NOTES.md",
			},
		);
		const mainTranslation = createTranslationSplitPane(mainPaper);
		const attTranslation = createTranslationSplitPane(attachment);
		if (!mainTranslation || !attTranslation) {
			throw new Error("Expected translation panes");
		}
		expect(attTranslation.sourcePdfKey).toBe(
			"attachments/Supplementary_Experiments.pdf",
		);
		expect(attTranslation.title).toContain("Supplementary_Experiments.pdf");
		expect(attTranslation.title).not.toContain("Main Paper Title");
		expect(attTranslation.path).toBe(attachment.path);
		expect(
			findTranslationPaneForPaper(
				[mainPaper, mainTranslation, attachment, attTranslation],
				attachment,
			)?.id,
		).toBe(attTranslation.id);
		expect(
			findTranslationPaneForPaper(
				[mainPaper, mainTranslation, attachment, attTranslation],
				mainPaper,
			)?.id,
		).toBe(mainTranslation.id);
	});

	it("exits maximized panel when explicitly opening notes with setNotesSplit or openTabNotes", () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const handle = {
			openPanel: vi.fn(),
			activatePanel: vi.fn(),
			isMaximizedPanel: vi.fn(() => true),
			exitMaximizedPanel: vi.fn(),
			readingColumns: vi.fn(() => null),
			rememberNotesSplitWidth: vi.fn(),
			restoreNotesSplitWidth: vi.fn(),
		};
		registerDockHandle(handle as unknown as DockHandle);
		try {
			setTabs([paper]);
			setActiveTabId(paper.id);
			setNotesSplit(true);
			expect(handle.exitMaximizedPanel).toHaveBeenCalled();
			handle.exitMaximizedPanel.mockClear();
			openTabNotes(paper.id);
			expect(handle.exitMaximizedPanel).toHaveBeenCalled();
		} finally {
			registerDockHandle(null);
		}
	});

	it("preserves layoutMode reading when toggling sidebar in reading mode", () => {
		uiStore.setState({ layoutMode: "reading", sidebarCollapsed: true });
		try {
			toggleSidebar();
			expect(uiStore.getState().layoutMode).toBe("reading");
		} finally {
			uiStore.setState({ layoutMode: "custom", sidebarCollapsed: false });
		}
	});

	it("does not exit maximized panel when opening an existing paper tab in reading mode", () => {
		const paper = makeTab("/vault/papers/a", {
			kind: "paper",
			mode: "pdf",
			notesPath: "/vault/papers/a/NOTES.md",
		});
		const handle = {
			openPanel: vi.fn(),
			activatePanel: vi.fn(),
			isMaximizedPanel: vi.fn(() => true),
			maximizeActivePanel: vi.fn(() => true),
			exitMaximizedPanel: vi.fn(),
		};
		registerDockHandle(handle as unknown as DockHandle);
		uiStore.setState({ layoutMode: "reading" });
		try {
			setTabs([paper]);
			openTab(paper.path, { preferMode: "pdf" });
			expect(handle.exitMaximizedPanel).not.toHaveBeenCalled();
			expect(uiStore.getState().layoutMode).toBe("reading");
		} finally {
			registerDockHandle(null);
			uiStore.setState({ layoutMode: "custom" });
		}
	});
});
