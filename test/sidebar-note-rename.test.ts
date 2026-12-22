/** @vitest-environment happy-dom */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useStore } from "zustand";
import i18n from "@/app/bootstrap/i18n";
import { RightSidebar } from "@/components/shell/right-sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DocumentContent } from "@/components/workspace/doc-view";
import { resetWorkspaceLayoutCacheForTests } from "@/lib/layout";
import * as tauri from "@/lib/platform/tauri";
import { uiStore } from "@/lib/shell/ui-store";
import { readVaultFile, writeVaultFile } from "@/lib/vault/fs";
import {
	refreshTree,
	setTree,
	setVaultPath,
	vaultStore,
} from "@/lib/vault/store";
import { moveVaultPath } from "@/lib/wiki";
import { persistFile } from "@/lib/workspace/persistence";
import { getSidebarDocuments } from "@/lib/workspace/sidebar-documents";
import { sidebarFileTarget } from "@/lib/workspace/sidebar-files";
import {
	openOrActivateSidebarTarget,
	switchSidebarPaperNote,
} from "@/lib/workspace/sidebar-tabs";
import { getTabs, setTabs, workspaceStore } from "@/lib/workspace/store";
import { createPlaceholderTab } from "@/lib/workspace/tabs/model";
import { loadTabResources } from "@/lib/workspace/tabs/resources";

vi.mock("@/components/agent/agent-panel", () => ({ AgentPanel: () => null }));
// Keep each DocumentContent real and observe the path supplied to the autosaving editor.
vi.mock("@/components/editor", () => ({
	MarkdownEditor: ({
		tabId,
		filePath,
		initialMarkdown,
		onPersist,
	}: {
		tabId: string;
		filePath: string | null;
		initialMarkdown: string;
		onPersist: (
			path: string,
			content: string,
			lastSaved: string,
		) => Promise<boolean>;
	}) => {
		useEffect(() => {
			if (!filePath) return;
			saveFromEditor.set(tabId, (content) =>
				onPersist(filePath, content, initialMarkdown),
			);
			return () => {
				saveFromEditor.delete(tabId);
			};
		}, [tabId, filePath, initialMarkdown, onPersist]);
		return createElement(
			"span",
			{ "data-editor": tabId, "data-file-path": filePath },
			initialMarkdown,
		);
	},
}));
vi.mock("@/lib/vault/fs", async (original) => ({
	...(await original<typeof import("@/lib/vault/fs")>()),
	readVaultFile: vi.fn(),
	writeVaultFile: vi.fn(),
	commitVaultText: async (path: string, _expected: string, content: string) => {
		await writeVaultFile(path, content);
		return true;
	},
}));
// The rail reads a note it swaps to through the same file guard as the app.
vi.mock("@tauri-apps/plugin-fs", async (original) => ({
	...(await original<typeof import("@tauri-apps/plugin-fs")>()),
	lstat: vi.fn(async () => ({ isSymlink: false })),
}));
vi.mock("@/lib/wiki/api", async (original) => ({
	...(await original<typeof import("@/lib/wiki/api")>()),
	applyWikiPaths: vi.fn(),
}));
vi.mock("@/lib/wiki", async (original) => ({
	...(await original<typeof import("@/lib/wiki")>()),
	moveVaultPath: vi.fn(),
}));
vi.mock("@/lib/vault/store", async (original) => ({
	...(await original<typeof import("@/lib/vault/store")>()),
	refreshTree: vi.fn(),
}));

const vault = "/vault";
const folder = "papers/study";
const mainExtra = "main-extra";
const mainCanonical = "main-canonical";
const pathFor = (name: string) => `${vault}/${folder}/${name}`;
const saveFromEditor = new Map<string, (content: string) => Promise<boolean>>();
let host: HTMLDivElement;
let root: Root;

function loadTree(...names: string[]) {
	setTree([
		{
			path: `${vault}/papers`,
			name: "papers",
			kind: "directory",
			children: [
				{
					path: `${vault}/${folder}`,
					name: "study",
					kind: "directory",
					children: names.map((name) => ({
						path: pathFor(name),
						name,
						kind: "file",
					})),
				},
			],
		},
	]);
}

function MainDocuments() {
	const tabs = useStore(workspaceStore, (state) => state.tabs);
	return tabs.map((tab) =>
		createElement(DocumentContent, {
			key: tab.id,
			tab,
			active: true,
			keepMounted: true,
			vaultPath: vault,
			editor: {
				fontSize: 14,
				showToolbar: false,
				notesPlaceholder: "",
				markdownPlaceholder: "",
				onTabPatch: () => {},
				onPersistFile: persistFile,
				onAssetsChanged: () => {},
			},
		}),
	);
}

beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	resetWorkspaceLayoutCacheForTests();
	localStorage.clear();
	await i18n.changeLanguage("en");
	setVaultPath(vault);
	uiStore.setState({ rightSidebarOpen: true, agentPanelMounted: false });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(
			createElement(
				TooltipProvider,
				null,
				createElement(MainDocuments),
				createElement(RightSidebar),
			),
		);
	});
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	setTabs([]);
	setTree([]);
	setVaultPath(null);
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

async function openSidebarNote(name: string, markdown: string) {
	const target = sidebarFileTarget(vault, `${folder}/${name}`);
	if (!target) throw new Error(`Missing sidebar target for ${name}`);
	let id: string | undefined;
	await act(async () => {
		id = await openOrActivateSidebarTarget(target, { file: { markdown } });
	});
	if (!id) throw new Error(`Could not open ${name}`);
	return id;
}

function tabTitle(id: string) {
	const title = host.querySelector<HTMLElement>(
		`[data-sidebar-view="${id}"].dv-default-tab .dv-default-tab-content`,
	);
	if (!title) throw new Error(`Missing sidebar tab title for ${id}`);
	return title;
}

function noteSwitcherButton(id: string) {
	return host.querySelector<HTMLElement>(
		`[data-sidebar-view="${id}"].dv-default-tab button[aria-label="${i18n.t("app:tabs.noteSwitcher")}"]`,
	);
}

async function editor(id: string) {
	return vi.waitFor(async () => {
		await act(async () => vi.dynamicImportSettled());
		const leaf = host.querySelector<HTMLElement>(`[data-editor="${id}"]`);
		if (!leaf) throw new Error(`Editor not mounted: ${id}`);
		return leaf;
	});
}

async function doubleClickTitle(id: string) {
	await act(async () => {
		tabTitle(id).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
	});
	return tabTitle(id).querySelector("input");
}

async function openContextMenu(id: string) {
	await act(async () => {
		tabTitle(id).dispatchEvent(
			new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
		);
	});
	return [...document.querySelectorAll('[role="menuitem"]')].map(
		(item) => item.textContent,
	);
}

it("keeps both editor save targets on the renamed file beside NOTES.md", async () => {
	const source = `${folder}/ideas.md`;
	const target = `${folder}/notes.md`;
	const canonical = `${folder}/NOTES.md`;
	const files = new Map([
		[source, "Extra note"],
		[canonical, "Canonical note"],
	]);
	vi.mocked(readVaultFile).mockImplementation(async (path) => {
		const content = files.get(path.slice(vault.length + 1));
		if (content === undefined) throw new Error(`No such file: ${path}`);
		return content;
	});
	vi.mocked(writeVaultFile).mockImplementation(async (path, content) => {
		files.set(path.slice(vault.length + 1), content);
	});
	vi.mocked(moveVaultPath).mockImplementation(async (_vault, from, to) => {
		const content = files.get(from);
		if (content === undefined || files.has(to))
			throw new Error("Move conflict");
		files.set(to, content);
		files.delete(from);
		return { updatedSources: [] };
	});
	vi.mocked(refreshTree).mockImplementation(async () => {
		loadTree(...[...files.keys()].map((path) => path.slice(folder.length + 1)));
	});
	await act(async () => {
		loadTree("NOTES.md", "ideas.md");
		setTabs([
			{
				...createPlaceholderTab(pathFor("ideas.md"), "markdown", mainExtra),
				notesPath: pathFor("NOTES.md"),
				markdownSeed: "Extra note",
				loaded: true,
			},
			{
				...createPlaceholderTab(pathFor("NOTES.md"), "markdown", mainCanonical),
				notesPath: pathFor("NOTES.md"),
				notesSeed: "Canonical note",
				loaded: true,
			},
		]);
	});
	const sidebarCanonical = await openSidebarNote("NOTES.md", "Canonical note");
	expect(await doubleClickTitle(sidebarCanonical)).toBeNull();
	const sidebar = await openSidebarNote("ideas.md", "Extra note");
	for (const id of [mainExtra, sidebar]) {
		expect((await editor(id)).dataset.filePath).toBe(pathFor("ideas.md"));
	}

	const input = await doubleClickTitle(sidebar);
	if (!input) throw new Error("Missing rename input for the extra note");
	expect(input.value).toBe("ideas");
	await act(async () => {
		input.value = "notes.md";
		input.dispatchEvent(
			new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
		);
	});

	expect(vi.mocked(moveVaultPath).mock.calls[0]?.slice(0, 3)).toEqual([
		vault,
		source,
		target,
	]);
	expect(files).toEqual(
		new Map([
			[canonical, "Canonical note"],
			[target, "Extra note"],
		]),
	);
	expect(getTabs().find((tab) => tab.id === mainExtra)).toMatchObject({
		path: pathFor("notes.md"),
		notesPath: pathFor("NOTES.md"),
	});
	expect(getSidebarDocuments().find((tab) => tab.id === sidebar)?.path).toBe(
		pathFor("notes.md"),
	);
	for (const id of [mainExtra, sidebar]) {
		const leaf = await editor(id);
		expect(leaf.dataset.filePath).toBe(pathFor("notes.md"));
		expect(leaf.textContent).toBe("Extra note");
		expect(leaf.closest("[data-paper-notes]")).toBeNull();
	}
	for (const id of [mainCanonical, sidebarCanonical]) {
		const leaf = await editor(id);
		expect(leaf.dataset.filePath).toBe(pathFor("NOTES.md"));
		expect(leaf.textContent).toBe("Canonical note");
		expect(leaf.closest("[data-paper-notes]")).not.toBeNull();
	}
	expect(await doubleClickTitle(sidebar)).toBeNull();

	for (const [id, content] of [
		[sidebar, "Edited in sidebar"],
		[mainExtra, "Edited in main"],
	]) {
		await act(async () => {
			const desktop = vi.spyOn(tauri, "isTauri").mockReturnValue(true);
			try {
				expect(await saveFromEditor.get(id)?.(content)).toBe(true);
			} finally {
				desktop.mockRestore();
			}
		});
		expect(writeVaultFile).toHaveBeenLastCalledWith(
			pathFor("notes.md"),
			content,
		);
		expect((await editor(mainExtra)).textContent).toBe(content);
		expect((await editor(sidebar)).textContent).toBe(content);
		expect((await editor(mainCanonical)).textContent).toBe("Canonical note");
		expect((await editor(sidebarCanonical)).textContent).toBe("Canonical note");
	}
	expect(files.get(canonical)).toBe("Canonical note");
	const { tree, paperFolders } = vaultStore.getState();
	expect(
		await loadTabResources(pathFor("notes.md"), vault, tree, paperFolders),
	).toMatchObject({ markdownSeed: "Edited in main", notesSeed: "" });
});

it("keeps ordinary Markdown out of the rename UI with a fully loaded tree", async () => {
	await act(async () => loadTree("outline.md"));
	expect(vaultStore.getState().paperFolders).toEqual([]);
	const id = await openSidebarNote("outline.md", "Outline");
	const labels = await openContextMenu(id);
	// Verify that the menu really opened before checking the absence of Rename.
	expect(labels).toContain(i18n.t("app:tabs.contextClose"));
	expect({
		title: tabTitle(id).textContent,
		renameMenu: labels.includes(i18n.t("app:tabs.renameNote")),
		renameInput: Boolean(await doubleClickTitle(id)),
	}).toEqual({ title: "outline.md", renameMenu: false, renameInput: false });
});

it("shows the note switcher on a rail note tab once the paper has several notes", async () => {
	await act(async () => loadTree("NOTES.md"));
	const single = await openSidebarNote("NOTES.md", "Canonical note");
	expect(noteSwitcherButton(single)).toBeNull();

	await act(async () => loadTree("NOTES.md", "ideas.md"));
	const extra = await openSidebarNote("ideas.md", "Extra note");
	expect(noteSwitcherButton(extra)).not.toBeNull();
});

it("swaps the rail note tab's document when another note is chosen", async () => {
	const files = new Map([
		[`${folder}/NOTES.md`, "Canonical note"],
		[`${folder}/ideas.md`, "Extra note"],
	]);
	vi.mocked(readVaultFile).mockImplementation(async (path) => {
		const content = files.get(path.slice(vault.length + 1));
		if (content === undefined) throw new Error(`No such file: ${path}`);
		return content;
	});
	await act(async () => loadTree("NOTES.md", "ideas.md"));
	const id = await openSidebarNote("NOTES.md", "Canonical note");
	expect((await editor(id)).textContent).toBe("Canonical note");

	await act(async () => {
		await switchSidebarPaperNote(id, pathFor("ideas.md"));
	});

	await vi.waitFor(async () => {
		expect(tabTitle(id).textContent).toBe("ideas");
		expect((await editor(id)).textContent).toBe("Extra note");
	});
	expect(getSidebarDocuments().find((tab) => tab.id === id)).toMatchObject({
		path: pathFor("ideas.md"),
		notesPath: pathFor("NOTES.md"),
	});
});
