/** @vitest-environment happy-dom */
import {
	createDockview,
	type DockviewApi,
	DockviewWillDropEvent,
	PanelTransfer,
} from "dockview";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sidebarTabContextMenuItems } from "@/components/shell/sidebar-tab-menu";
import {
	buildTabGroupChipContextMenuItems,
	type TabContextMenuItem,
} from "@/components/workspace/tab-context-menu";
import {
	getCachedWorkspaceLayout,
	resetChromeLayoutStoreForTests,
	resetWorkspaceLayoutCacheForTests,
} from "@/lib/layout";
import { registerLayoutController, uiStore } from "@/lib/shell/ui-store";
import { lastPaperNote } from "@/lib/workspace/paper-notes";
import {
	closeFocusedSidebarTab,
	cycleFocusedSidebarTab,
	newSidebarTab,
	trackSidebarTabInteraction,
} from "@/lib/workspace/sidebar-tab-actions";
import {
	closeSidebarTab,
	closeSidebarTranslation,
	connectSidebarDock,
	DEFAULT_SIDEBAR_AGENT,
	openOrActivateSidebarTarget,
	openSidebarTranslation,
	restrictSidebarTabDrop,
	type SidebarTarget,
	settleSidebarComparisons,
	sidebarChatState,
	sidebarSwarmState,
	sidebarTranslationOpen,
	switchSidebarPaperNote,
	updateSidebarBrowser,
} from "@/lib/workspace/sidebar-tabs";
import {
	type PdfViewerHandle,
	registerPdfHandle,
} from "@/lib/workspace/viewer/pdf-viewer-registry";

const vault = vi.hoisted(() => ({
	path: "/vault",
	paperFolders: [] as string[],
}));
vi.mock("@/lib/vault/store", () => ({
	getVaultPath: () => vault.path,
	vaultLoadGeneration: () => 0,
	vaultStore: {
		getState: () => ({ paperFolders: vault.paperFolders }),
		subscribe: () => () => {},
	},
}));
vi.mock("@/lib/workspace/store", () => ({
	currentWindowLabel: () => "main",
	getTabs: () => [],
}));
vi.mock("@/lib/workspace/sidebar-files", () => ({
	currentSidebarPaperNotes: (viewId?: string) =>
		`papers/${viewId ?? "current"}/NOTES.md`,
	preferredPaperNotePath: (path: string) => path,
	sidebarVaultRelative: (root: string, path: string) =>
		path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null,
}));

const key = "agentero-sidebar-tabs::main::/vault";
const tabMenuLabels = {
	copyPath: "Copy path",
	copiedPath: "Path copied",
	copyPathFailed: "Could not copy path",
	openNotes: "Open Notes",
	exportAnnotatedPdf: "Export Annotated PDF",
	moveToMain: "Move to Main Area",
	moveToNewWindow: "Move to New Window",
	close: "Close",
	closeOthers: "Close Others",
	closeAll: "Close All",
	createTabGroup: "New Tab Group",
	removeFromTabGroup: "Remove from Tab Group",
	defaultGroupName: "Group",
};
let root: HTMLDivElement;
let api: DockviewApi;
let disconnect: (() => void) | undefined;

function tabMenuLabelsOf(items: TabContextMenuItem[]): string[] {
	return items.flatMap((item) => {
		if (typeof item === "string") return [];
		if (item.element) return [item.element.textContent ?? ""];
		return item.label ? [item.label] : [];
	});
}

function runTabMenuItem(items: TabContextMenuItem[], label: string): void {
	const item = items.find((candidate) => {
		if (typeof candidate === "string") return false;
		if (candidate.element) return candidate.element.textContent === label;
		return candidate.label === label;
	});
	if (!item || typeof item === "string") throw new Error(`Missing ${label}`);
	if (item.element) item.element.click();
	else item.action?.();
}

beforeEach(() => {
	vault.path = "/vault";
	vault.paperFolders = [];
	const storage = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => storage.set(key, value),
		removeItem: (key: string) => storage.delete(key),
	});
	resetWorkspaceLayoutCacheForTests();
	resetChromeLayoutStoreForTests();
	uiStore.setState({ rightSidebarOpen: false, agentWindowOpen: false });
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
	registerLayoutController(null);
	disconnect?.();
	api.dispose();
	root.remove();
	vi.unstubAllGlobals();
});

it.each([
	[420, 420, 400],
	[900, 450, 800],
])(
	"splits the comparison within a %ipx sidebar and closes the pair",
	async (width, paneWidth, paneHeight) => {
		api.layout(width, 800, true);
		disconnect = connectSidebarDock(api, vault.path, {
			title: (target) => target.kind,
		});
		const target = {
			kind: "pdf",
			vaultRelPath: "papers/paper/paper.pdf",
		} as const;
		const source = await openOrActivateSidebarTarget(target);
		const otherPdf = await openOrActivateSidebarTarget({
			...target,
			vaultRelPath: "papers/paper/appendix.pdf",
		});
		if (!source || !otherPdf) throw new Error("PDF panels missing");
		const bytes = new ArrayBuffer(8);
		openSidebarTranslation(source, bytes);
		const translation = api.activePanel;
		if (!translation) throw new Error("Translation panel missing");
		expect(api.groups).toHaveLength(2);
		expect(translation.api.group.api.width).toBe(paneWidth);
		expect(translation.api.group.api.height).toBe(paneHeight);
		expect(translation.params?.target).toEqual({
			...target,
			pane: "translation",
			sourceViewId: source,
		});
		expect(translation.params?.file.pdfBytes).toBe(bytes);
		expect(sidebarTranslationOpen(source)).toBe(true);
		expect(sidebarTranslationOpen(otherPdf)).toBe(false);
		openSidebarTranslation(source, bytes);
		expect(api.activePanel?.id).toBe(translation.id);
		expect(await openOrActivateSidebarTarget(target)).toBe(source);

		closeSidebarTranslation(source);
		expect(api.getPanel(translation.id)).toBeUndefined();
		expect(api.activePanel?.id).toBe(source);
		openSidebarTranslation(source, bytes);
		const reopened = api.activePanel;
		if (!reopened) throw new Error("Reopened translation panel missing");
		api.getPanel(otherPdf)?.api.setActive();
		expect(api.activePanel?.id).toBe(otherPdf);
		await closeSidebarTab(reopened.id);
		expect(sidebarTranslationOpen(source)).toBe(false);
		expect(api.activePanel?.id).toBe(source);
		openSidebarTranslation(source, bytes);
		await closeSidebarTab(source);
		expect(api.getPanel(source)).toBeUndefined();
		expect(sidebarTranslationOpen(source)).toBe(false);
		expect(api.getPanel(otherPdf)).toBeDefined();
		expect(api.groups).toHaveLength(1);
	},
);

it("opens a fresh terminal tab each time and keeps its cwd", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	const first = await openOrActivateSidebarTarget({
		kind: "terminal",
		cwd: "/vault/sub",
	});
	if (!first) throw new Error("terminal panel missing");
	expect(api.getPanel(first)?.params?.target).toEqual({
		kind: "terminal",
		cwd: "/vault/sub",
	});
	const second = await openOrActivateSidebarTarget({
		kind: "terminal",
		cwd: "/vault/sub",
	});
	expect(second).not.toBe(first);
	expect(
		api.panels.filter(
			(panel) =>
				(panel.params?.target as SidebarTarget | undefined)?.kind ===
				"terminal",
		),
	).toHaveLength(2);
});

it("opens a single files tab and reuses it", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	const first = await openOrActivateSidebarTarget({ kind: "files" });
	expect(first).toBeTruthy();
	const panel = first ? api.getPanel(first) : undefined;
	expect(panel?.params.target).toEqual({ kind: "files" });
	expect(panel?.title).toBe("files");
	expect(await openOrActivateSidebarTarget({ kind: "files" })).toBe(first);
});

it("opens a single graph tab, reuses it, and restores it from snapshot", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	const first = await openOrActivateSidebarTarget({ kind: "graph" });
	if (!first) throw new Error("graph panel missing");
	const panel = api.getPanel(first);
	expect(panel?.params.target).toEqual({ kind: "graph" });
	expect(panel?.title).toBe("graph");
	expect(await openOrActivateSidebarTarget({ kind: "graph" })).toBe(first);
	if (panel) {
		const menuLabels = tabMenuLabelsOf(
			sidebarTabContextMenuItems(
				{ panel, group: panel.api.group, api },
				{ vaultPath: vault.path, labels: tabMenuLabels },
			),
		);
		expect(menuLabels).not.toContain(tabMenuLabels.moveToMain);
	}
	const saved = getCachedWorkspaceLayout(vault.path)?.sidebarDock as
		| { tabs?: Array<{ viewId: string; target: SidebarTarget }> }
		| undefined;
	expect(saved?.tabs).toContainEqual({
		viewId: first,
		target: { kind: "graph" },
	});

	disconnect();
	api.clear();
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.getPanel(first)).toBeDefined());
	expect(api.getPanel(first)?.params.target).toEqual({ kind: "graph" });
	expect(await openOrActivateSidebarTarget({ kind: "graph" })).toBe(first);
});

it("switches a rail notes tab to another note of the paper in place", async () => {
	vault.paperFolders = ["/vault/papers/paper"];
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	const id = await openOrActivateSidebarTarget({
		kind: "notes",
		vaultRelPath: "papers/paper/NOTES.md",
	});
	if (!id) throw new Error("notes panel missing");
	expect(api.getPanel(id)?.title).toBe("paper");

	await switchSidebarPaperNote(id, "/vault/papers/paper/ideas.md");

	expect(api.getPanel(id)?.params).toMatchObject({
		target: { kind: "notes", vaultRelPath: "papers/paper/ideas.md" },
		paperNotes: "/vault/papers/paper/NOTES.md",
	});
	expect(api.getPanel(id)?.title).toBe("ideas");
	expect(lastPaperNote("/vault/papers/paper")).toBe(
		"/vault/papers/paper/ideas.md",
	);
});

it.each([420, 900])(
	"stacks a second paper's comparison into the existing translation pane at %ipx",
	async (width) => {
		api.layout(width, 800, true);
		disconnect = connectSidebarDock(api, vault.path, {
			title: (target) => target.kind,
		});
		const first = await openOrActivateSidebarTarget({
			kind: "pdf",
			vaultRelPath: "papers/a/a.pdf",
		});
		if (!first) throw new Error("First PDF panel missing");
		openSidebarTranslation(first, new ArrayBuffer(8));
		const firstTranslation = api.activePanel;
		if (!firstTranslation) throw new Error("First translation missing");

		const second = await openOrActivateSidebarTarget({
			kind: "pdf",
			vaultRelPath: "papers/b/b.pdf",
		});
		if (!second) throw new Error("Second PDF panel missing");
		expect(api.getPanel(second)?.api.group).toBe(
			api.getPanel(first)?.api.group,
		);

		openSidebarTranslation(second, new ArrayBuffer(8));
		const secondTranslation = api.activePanel;
		if (!secondTranslation) throw new Error("Second translation missing");
		expect(api.groups).toHaveLength(2);
		expect(secondTranslation.api.group).toBe(firstTranslation.api.group);
	},
);

it.each([420, 900])(
	"shows each paper's translation when switching source tabs at %ipx",
	async (width) => {
		api.layout(width, 800, true);
		disconnect = connectSidebarDock(api, vault.path, {
			title: (target) => target.kind,
		});
		const first = await openOrActivateSidebarTarget({
			kind: "pdf",
			vaultRelPath: "papers/a/a.pdf",
		});
		const second = await openOrActivateSidebarTarget({
			kind: "pdf",
			vaultRelPath: "papers/b/b.pdf",
		});
		if (!first || !second) throw new Error("PDF panels missing");
		openSidebarTranslation(first, new ArrayBuffer(8));
		const firstTranslation = api.activePanel;
		if (!firstTranslation) throw new Error("First translation missing");
		openSidebarTranslation(second, new ArrayBuffer(8));
		const secondTranslation = api.activePanel;
		if (!secondTranslation) throw new Error("Second translation missing");

		api.getPanel(first)?.api.setActive();
		await vi.waitFor(() =>
			expect(firstTranslation.api.group.activePanel).toBe(firstTranslation),
		);
		expect(firstTranslation.api.group.activePanel).not.toBe(secondTranslation);

		api.getPanel(second)?.api.setActive();
		await vi.waitFor(() =>
			expect(firstTranslation.api.group.activePanel).toBe(secondTranslation),
		);

		firstTranslation.api.setActive();
		await vi.waitFor(() =>
			expect(api.getPanel(first)?.api.group.activePanel?.id).toBe(first),
		);
		secondTranslation.api.setActive();
		await vi.waitFor(() =>
			expect(api.getPanel(second)?.api.group.activePanel?.id).toBe(second),
		);
	},
);

it("restores split comparison targets without persisting PDF bytes", async () => {
	api.layout(420, 800, true);
	const options = { title: (target: { kind: string }) => target.kind };
	disconnect = connectSidebarDock(api, vault.path, options);
	const source = await openOrActivateSidebarTarget({
		kind: "pdf",
		vaultRelPath: "papers/paper/paper.pdf",
	});
	if (!source) throw new Error("PDF panel missing");
	openSidebarTranslation(source, new ArrayBuffer(8));
	const companion = api.activePanel?.id;
	if (!companion) throw new Error("Translation panel missing");

	disconnect();
	api.dispose();
	api = createDockview(root, {
		createComponent: () => ({
			element: document.createElement("div"),
			init() {},
		}),
	});
	disconnect = connectSidebarDock(api, vault.path, options);
	await vi.waitFor(() => expect(api.activePanel?.id).toBe(companion));
	api.layout(420, 800, true);
	expect(api.groups).toHaveLength(2);
	expect(api.activePanel?.api.group.api.width).toBe(420);
	expect(api.activePanel?.api.group.api.height).toBe(400);
	expect(api.getPanel(companion)?.params?.file).toBeUndefined();
	expect(sidebarTranslationOpen(source)).toBe(true);

	disconnect();
	api.dispose();
	api = createDockview(root, {
		createComponent: () => ({
			element: document.createElement("div"),
			init() {},
		}),
	});
	disconnect = connectSidebarDock(api, vault.path, {
		...options,
		restoreTarget: async (target) =>
			target.kind === "pdf" && !target.pane ? null : target,
	});
	await vi.waitFor(() => expect(api.activePanel?.api.component).toBe("agent"));
	expect(api.getPanel(companion)).toBeUndefined();
	expect(api.groups).toHaveLength(1);
});

it("re-stacks a narrow comparison only after the sidebar width settles", async () => {
	api.layout(900, 800, true);
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	const sourceId = await openOrActivateSidebarTarget({
		kind: "pdf",
		vaultRelPath: "papers/paper/paper.pdf",
	});
	const source = sourceId && api.getPanel(sourceId);
	if (!source) throw new Error("PDF panel missing");
	openSidebarTranslation(source.id, new ArrayBuffer(8));
	const companion = api.activePanel;
	if (!companion) throw new Error("Translation panel missing");
	const sourceGroup = source.api.group;
	const companionGroup = companion.api.group;
	// Opened wide: the pair starts side-by-side.
	expect(companionGroup.api.height).toBe(800);

	// Narrowing the rail does not touch the pair until the width settles.
	api.layout(420, 800, true);
	expect(companionGroup.api.height).toBe(800);
	settleSidebarComparisons(420);
	expect(companionGroup.api.width).toBe(420);
	expect(companionGroup.api.height + sourceGroup.api.height).toBe(800);
	expect(api.getPanel(source.id)).toBe(source);
	expect(api.getPanel(companion.id)).toBe(companion);
	expect(source.api.group).toBe(sourceGroup);
	expect(companion.api.group).toBe(companionGroup);
});

it("keeps a stacked comparison stacked when the sidebar grows", async () => {
	api.layout(420, 800, true);
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	const sourceId = await openOrActivateSidebarTarget({
		kind: "pdf",
		vaultRelPath: "papers/paper/paper.pdf",
	});
	const source = sourceId && api.getPanel(sourceId);
	if (!source) throw new Error("PDF panel missing");
	openSidebarTranslation(source.id, new ArrayBuffer(8));
	const companion = api.activePanel;
	if (!companion) throw new Error("Translation panel missing");
	const companionGroup = companion.api.group;
	// Opened narrow: the pair stacks below the source.
	expect(companionGroup.api.height).toBe(400);

	// Widening the rail must not flip the stacked pair to side-by-side:
	// the comparison direction only changes on a user gesture.
	api.layout(790, 800, true);
	settleSidebarComparisons(900);
	expect(companionGroup.api.height).toBe(400);
	expect(companionGroup.api.width).toBe(900);
	expect(api.getPanel(source.id)).toBe(source);
	expect(api.getPanel(companion.id)).toBe(companion);
});

it("keeps a comparison group in place when it also holds another tab", async () => {
	api.layout(420, 800, true);
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	const source = await openOrActivateSidebarTarget({
		kind: "pdf",
		vaultRelPath: "papers/paper/paper.pdf",
	});
	if (!source) throw new Error("PDF panel missing");
	openSidebarTranslation(source, new ArrayBuffer(8));
	const companionGroup = api.activePanel?.api.group;
	if (!companionGroup) throw new Error("Translation group missing");
	const notes = await openOrActivateSidebarTarget({
		kind: "notes",
		vaultRelPath: "papers/paper/NOTES.md",
	});
	if (!notes) throw new Error("Notes panel missing");
	settleSidebarComparisons(900);
	expect(companionGroup.api.width).toBe(900);
	expect(companionGroup.api.height).toBe(400);
	expect(api.getPanel(notes)?.api.group).toBe(companionGroup);
});

it("expands the collapsed rail and creates a fresh launcher for each new-tab request", async () => {
	registerLayoutController({
		setRightCollapsed: (collapsed) =>
			uiStore.setState({ rightSidebarOpen: !collapsed }),
	} as NonNullable<Parameters<typeof registerLayoutController>[0]>);
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	newSidebarTab();
	await vi.waitFor(() =>
		expect(api.activePanel?.api.component).toBe("launcher"),
	);
	const first = api.activePanel?.id;
	expect(uiStore.getState().rightSidebarOpen).toBe(true);
	expect(api.activePanel?.params?.target).toEqual({
		kind: "launcher",
		notesPath: "papers/current/NOTES.md",
		focusSearch: true,
	});
	newSidebarTab();
	expect(api.activePanel?.id).not.toBe(first);
	expect(
		api.panels.filter((panel) => panel.api.component === "launcher"),
	).toHaveLength(2);
});

it("routes a close from a non-focusable right sidebar surface to the active sidebar tab", async () => {
	root.dataset.rightSidebar = "";
	const stop = trackSidebarTabInteraction();
	try {
		disconnect = connectSidebarDock(api, vault.path, {
			title: (target) => target.kind,
		});
		const viewId = await openOrActivateSidebarTarget({ kind: "launcher" });
		uiStore.setState({ rightSidebarOpen: true });
		root.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		expect(closeFocusedSidebarTab()).toBe(true);
		expect(api.getPanel(viewId ?? "")).toBeUndefined();
		await openOrActivateSidebarTarget({ kind: "launcher" });
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		expect(closeFocusedSidebarTab()).toBe(false);
	} finally {
		stop();
	}
});

it("closes the sole sidebar tab only while the sidebar owns focus", async () => {
	root.dataset.rightSidebar = "";
	const stop = trackSidebarTabInteraction();
	try {
		registerLayoutController({
			setRightCollapsed: (collapsed) =>
				uiStore.setState({ rightSidebarOpen: !collapsed }),
		} as NonNullable<Parameters<typeof registerLayoutController>[0]>);
		disconnect = connectSidebarDock(api, vault.path, {
			title: (target) => target.kind,
		});
		await vi.waitFor(() => expect(api.panels).toHaveLength(1));
		const soleTab = api.panels[0].id;
		uiStore.setState({ rightSidebarOpen: true });
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		expect(closeFocusedSidebarTab()).toBe(false);
		expect(api.getPanel(soleTab)).toBeDefined();
		root.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		expect(closeFocusedSidebarTab()).toBe(true);
		expect(api.getPanel(soleTab)).toBeUndefined();
		expect(uiStore.getState().rightSidebarOpen).toBe(false);
		expect(closeFocusedSidebarTab()).toBe(false);
	} finally {
		stop();
	}
});

it("leaves the sole sidebar tab open after clicking back into the workspace", async () => {
	root.dataset.rightSidebar = "";
	const mainView = document.createElement("button");
	mainView.dataset.workspaceView = "paper-source";
	document.body.append(mainView);
	const stop = trackSidebarTabInteraction();
	try {
		disconnect = connectSidebarDock(api, vault.path, {
			title: (target) => target.kind,
		});
		const sidebarTab = await openOrActivateSidebarTarget({ kind: "launcher" });
		uiStore.setState({ rightSidebarOpen: true });

		root.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		mainView.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		mainView.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
		expect(closeFocusedSidebarTab()).toBe(false);
		expect(api.getPanel(sidebarTab ?? "")).toBeDefined();
	} finally {
		stop();
		mainView.remove();
	}
});

it("cycles the focused sidebar in visual tab order without sending the shortcut to the main dock", async () => {
	root.dataset.rightSidebar = "";
	const stop = trackSidebarTabInteraction();
	try {
		disconnect = connectSidebarDock(api, vault.path, {
			title: (target) => target.kind,
		});
		const pdfId = await openOrActivateSidebarTarget({
			kind: "pdf",
			vaultRelPath: "paper.pdf",
		});
		const launcherId = await openOrActivateSidebarTarget({ kind: "launcher" });
		const agentId = api.groups[0].panels[0].id;
		api.getPanel(pdfId ?? "")?.api.moveTo({ index: 0 });
		uiStore.setState({ rightSidebarOpen: true });
		root.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		expect(cycleFocusedSidebarTab(-1)).toBe(true);
		expect(api.activePanel?.id).toBe(launcherId);
		expect(cycleFocusedSidebarTab(1)).toBe(true);
		expect(api.activePanel?.id).toBe(pdfId);
		expect(cycleFocusedSidebarTab(1)).toBe(true);
		expect(api.activePanel?.id).toBe(agentId);
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		expect(cycleFocusedSidebarTab(-1)).toBe(false);
		expect(api.activePanel?.id).toBe(agentId);
	} finally {
		stop();
	}
});

it("uses the focused iframe to route native tab shortcuts even without a parent pointer event", async () => {
	root.dataset.rightSidebar = "";
	const frame = document.createElement("iframe");
	frame.setAttribute("sandbox", "allow-scripts");
	frame.srcdoc = "<p>Preview</p>";
	root.append(frame);
	const stop = trackSidebarTabInteraction();
	try {
		disconnect = connectSidebarDock(api, vault.path, {
			title: (target) => target.kind,
		});
		await openOrActivateSidebarTarget({
			kind: "html",
			vaultRelPath: "report.html",
		});
		const html = api.activePanel;
		const agent = api.groups[0].panels[0];
		uiStore.setState({ rightSidebarOpen: true });
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		frame.focus();
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		expect(document.activeElement).toBe(frame);
		expect(cycleFocusedSidebarTab(-1)).toBe(true);
		expect(api.activePanel).toBe(agent);
		frame.blur();
		expect(cycleFocusedSidebarTab(1)).toBe(true);
		expect(api.activePanel).toBe(html);
	} finally {
		stop();
	}
});

it("keeps the main workspace paper as the launcher source while opening and focusing a different sidebar PDF", async () => {
	root.dataset.rightSidebar = "";
	const mainPaper = document.createElement("button");
	mainPaper.dataset.workspaceView = "paper-b";
	document.body.append(mainPaper);
	const stop = trackSidebarTabInteraction();
	try {
		disconnect = connectSidebarDock(api, vault.path, {
			title: (target) => target.kind,
		});
		mainPaper.focus();
		const sidebarPdf = await openOrActivateSidebarTarget({
			kind: "pdf",
			vaultRelPath: "papers/paper-a/a.pdf",
		});
		const sidebarSurface = document.createElement("button");
		sidebarSurface.dataset.sidebarView = sidebarPdf;
		root.append(sidebarSurface);
		sidebarSurface.focus();
		newSidebarTab();
		expect(api.activePanel?.params?.target.notesPath).toBe(
			"papers/paper-b/NOTES.md",
		);
	} finally {
		stop();
		mainPaper.remove();
	}
});

it("saves the new order when a tab moves within the sidebar group", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	const pdfId = await openOrActivateSidebarTarget({
		kind: "pdf",
		vaultRelPath: "paper.pdf",
	});
	const pdf = api.getPanel(pdfId ?? "");
	const agentId = api.groups[0].panels[0].id;
	pdf?.api.moveTo({ index: 0 });
	expect(api.groups[0].panels.map((panel) => panel.id)).toEqual([
		pdfId,
		agentId,
	]);
	expect(
		(
			(
				getCachedWorkspaceLayout(vault.path)?.sidebarDock as
					| { tabs?: Array<{ viewId: string }> }
					| undefined
			)?.tabs ?? []
		).map((tab) => tab.viewId),
	).toEqual([pdfId, agentId]);
});

it("accepts internal sidebar drops across content, edges, and groups", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	const viewId = await openOrActivateSidebarTarget({
		kind: "pdf",
		vaultRelPath: "paper.pdf",
	});
	const group = api.groups[0];
	const drop = (
		kind: "tab" | "header_space" | "content",
		sourceGroup: string,
		sourceView: string | null,
		sourceDock = api.id,
	) => {
		const event = new DockviewWillDropEvent({
			api,
			group,
			kind,
			nativeEvent: new PointerEvent("pointerup"),
			position: "center",
			getData: () => new PanelTransfer(sourceDock, sourceGroup, sourceView),
		});
		restrictSidebarTabDrop(event);
		return event.defaultPrevented;
	};
	expect(drop("tab", group.id, viewId ?? null)).toBe(false);
	expect(drop("header_space", group.id, viewId ?? null)).toBe(false);
	expect(drop("content", group.id, viewId ?? null)).toBe(false);
	expect(drop("tab", "external-group", viewId ?? null)).toBe(false);
	expect(drop("tab", group.id, viewId ?? null, "external-dock")).toBe(true);
	expect(
		drop("content", "external-group", viewId ?? null, "external-dock"),
	).toBe(true);
	expect(drop("header_space", group.id, null)).toBe(true);
});

it("opens new tabs in the active right-sidebar group", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.groups).toHaveLength(1));
	const firstGroupId = api.groups[0].id;
	const anchor = api.addPanel({
		id: "split-anchor",
		component: "launcher",
		params: { target: { kind: "launcher" } },
		title: "launcher",
		position: { referenceGroup: api.groups[0], direction: "right" },
	});
	const targetGroup = anchor.api.group;
	expect(targetGroup.id).not.toBe(firstGroupId);
	expect(api.groups).toHaveLength(2);
	const pdfId = await openOrActivateSidebarTarget({
		kind: "pdf",
		vaultRelPath: "paper.pdf",
	});
	expect(api.getPanel(pdfId ?? "")?.api.group).toBe(targetGroup);
});

it("restores the saved order and active tab without rewriting the snapshot mid-restore", async () => {
	const first = { viewId: "view-first", target: DEFAULT_SIDEBAR_AGENT };
	const second = {
		viewId: "view-second",
		target: { kind: "agent", scopeId: "second" },
	};
	const snapshot = {
		tabs: [first, second],
		activeViewId: first.viewId,
		expanded: false,
	};
	localStorage.setItem(key, JSON.stringify(snapshot));
	let resume!: (target: SidebarTarget) => void;
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
		restoreTarget: (target) =>
			target.kind !== "agent" || target.scopeId
				? Promise.resolve(target)
				: new Promise((resolve) => {
						resume = resolve;
					}),
	});
	uiStore.setState({ rightSidebarOpen: true });
	expect(JSON.parse(localStorage.getItem(key) ?? "null")).toEqual(snapshot);
	resume(DEFAULT_SIDEBAR_AGENT);
	await vi.waitFor(() => expect(api.activePanel?.id).toBe(first.viewId));
	expect(api.groups[0].panels.map((panel) => panel.id)).toEqual([
		first.viewId,
		second.viewId,
	]);
	openOrActivateSidebarTarget(DEFAULT_SIDEBAR_AGENT);
	expect(api.groups[0].panels).toHaveLength(2);
	const migrated = getCachedWorkspaceLayout(vault.path)?.sidebarDock as
		| Record<string, unknown>
		| undefined;
	expect(migrated).toBeDefined();
	expect("expanded" in (migrated ?? {})).toBe(false);
	const migratedLayout = migrated?.layout as {
		grid: { root: { type: string; data: Array<{ type: string }> } };
		panels: Record<string, { params: { target: unknown } }>;
	};
	expect(migratedLayout.grid.root.type).toBe("branch");
	expect(migratedLayout.grid.root.data[0].type).toBe("leaf");
	expect(migratedLayout.panels[first.viewId].params.target).toEqual(
		first.target,
	);
});

it("restores tab groups from a single-group layout", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.groups).toHaveLength(1));
	const pdfId = await openOrActivateSidebarTarget({
		kind: "pdf",
		vaultRelPath: "papers/paper.pdf",
	});
	const panel = api.getPanel(pdfId ?? "");
	if (!panel) throw new Error("PDF panel missing");
	const groupId = panel.api.group.id;
	const tabGroup = api.createTabGroup({
		groupId,
		label: "Reading",
		color: "blue",
	});
	api.addPanelToTabGroup({
		groupId,
		tabGroupId: tabGroup.id,
		panelId: panel.id,
	});
	tabGroup.collapse();
	await vi.waitFor(() => {
		const saved = getCachedWorkspaceLayout(vault.path)?.sidebarDock as
			| {
					layout?: {
						grid: {
							root: {
								type: string;
								data: Array<{ data: { tabGroups: unknown[] } }>;
							};
						};
					};
			  }
			| undefined;
		expect(saved?.layout?.grid.root.type).toBe("branch");
		expect(saved?.layout?.grid.root.data).toHaveLength(1);
		expect(saved?.layout?.grid.root.data[0].data.tabGroups).toEqual([
			expect.objectContaining({
				id: tabGroup.id,
				label: "Reading",
				color: "blue",
				collapsed: true,
			}),
		]);
	});

	disconnect?.();
	disconnect = undefined;
	api.dispose();
	root.remove();
	root = document.createElement("div");
	document.body.append(root);
	api = createDockview(root, {
		createComponent: () => ({
			element: document.createElement("div"),
			init() {},
		}),
	});
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.getPanel(pdfId ?? "")).toBeDefined());
	const restored = api.getTabGroups({ groupId });
	expect(restored).toHaveLength(1);
	expect(restored[0].label).toBe("Reading");
	expect(restored[0].color).toBe("blue");
	expect(restored[0].collapsed).toBe(true);
});

it("restores a saved split layout with its active group and panel order", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.groups).toHaveLength(1));
	const agentId = api.groups[0].panels[0].id;
	const pdf = {
		kind: "pdf",
		vaultRelPath: "papers/paper.pdf",
	} as const;
	const pdfId = await openOrActivateSidebarTarget(pdf);
	const notes = api.addPanel({
		id: "view-notes",
		component: "notes",
		params: {
			target: {
				kind: "notes",
				vaultRelPath: "papers/paper/NOTES.md",
			},
		},
		title: "NOTES.md",
		position: { referenceGroup: api.groups[0], direction: "right" },
	});
	type SavedSplitDock = {
		layout?: {
			grid: { root: { type: string; data: Array<{ size?: number }> } };
			activeGroup?: string;
			panels: Record<string, { params: { target: { kind: string } } }>;
		};
	};
	await vi.waitFor(() => {
		const saved = getCachedWorkspaceLayout(vault.path)?.sidebarDock as
			| SavedSplitDock
			| undefined;
		expect(saved?.layout?.grid.root.type).toBe("branch");
		expect(saved?.layout?.activeGroup).toBe(notes.api.group.id);
	});
	const saved = getCachedWorkspaceLayout(vault.path)
		?.sidebarDock as SavedSplitDock;
	expect(saved.layout?.grid.root.data).toHaveLength(2);
	expect(
		saved.layout?.grid.root.data.every((node) => typeof node.size === "number"),
	).toBe(true);
	expect(saved.layout?.panels[pdfId ?? ""].params).toEqual({ target: pdf });
	expect(saved.layout?.panels[notes.id].params.target.kind).toBe("notes");

	disconnect?.();
	disconnect = undefined;
	api.dispose();
	root.remove();
	root = document.createElement("div");
	document.body.append(root);
	api = createDockview(root, {
		createComponent: () => ({
			element: document.createElement("div"),
			init() {},
		}),
	});
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.groups).toHaveLength(2));
	expect(api.panels.map((panel) => panel.id)).toEqual([
		agentId,
		pdfId,
		notes.id,
	]);
	expect(api.activePanel?.id).toBe(notes.id);
	expect(api.groups.map((group) => group.panels[0].id)).toEqual([
		agentId,
		notes.id,
	]);
});

it("restores an HTTP browser tab and saves its navigated address without persisting a page title", async () => {
	localStorage.setItem(
		key,
		JSON.stringify({
			tabs: [
				{
					viewId: "view-browser",
					target: { kind: "browser", url: "https://example.org/" },
				},
				{
					viewId: "view-invalid-browser",
					target: { kind: "browser", url: "file:///private/report.html" },
				},
			],
			activeViewId: "view-browser",
			expanded: false,
		}),
	);
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.activePanel?.id).toBe("view-browser"));
	expect(api.getPanel("view-invalid-browser")).toBeUndefined();
	updateSidebarBrowser(
		"view-browser",
		"https://example.org/reading",
		"Example Reading",
	);
	expect(api.activePanel?.api.title).toBe("Example Reading");
	const savedSidebar = getCachedWorkspaceLayout(vault.path)?.sidebarDock as
		| {
				tabs?: unknown[];
				layout?: { panels: Record<string, { title: string }> };
		  }
		| undefined;
	expect(savedSidebar?.tabs).toEqual([
		{
			viewId: "view-browser",
			target: { kind: "browser", url: "https://example.org/reading" },
		},
	]);
	expect(savedSidebar?.layout?.panels["view-browser"].title).toBe("browser");
});

it("offers file, notes, PDF, close, group, and move actions in the rail tab menu", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.groups).toHaveLength(1));
	const pdfId = await openOrActivateSidebarTarget({
		kind: "pdf",
		vaultRelPath: "papers/paper/source/paper.pdf",
	});
	const panel = api.getPanel(pdfId ?? "");
	if (!panel) throw new Error("PDF panel missing");
	registerPdfHandle(pdfId ?? "", {
		exportAnnotatedPdf: vi.fn(async () => {}),
	} as unknown as PdfViewerHandle);
	try {
		const group = panel.api.group;
		const menu = sidebarTabContextMenuItems(
			{ panel, group, api, event: new MouseEvent("contextmenu") },
			{
				vaultPath: vault.path,
				paperFolders: ["/vault/papers/paper"],
				labels: tabMenuLabels,
			},
		);
		expect(tabMenuLabelsOf(menu)).toEqual(
			expect.arrayContaining([
				"Open Notes",
				"Export Annotated PDF",
				"Copy path",
				"Close",
				"Close Others",
				"Close All",
				"New Tab Group",
				"Move to Main Area",
			]),
		);
		runTabMenuItem(menu, "Open Notes");
		await vi.waitFor(() =>
			expect(
				api.panels.some(
					(candidate) =>
						(candidate.params as { target: SidebarTarget }).target.kind ===
						"notes",
				),
			).toBe(true),
		);

		const withNotes = sidebarTabContextMenuItems(
			{ panel, group, api, event: new MouseEvent("contextmenu") },
			{
				vaultPath: vault.path,
				paperFolders: ["/vault/papers/paper"],
				labels: tabMenuLabels,
			},
		);
		runTabMenuItem(withNotes, "New Tab Group");
		expect(api.getTabGroups({ groupId: group.id })).toHaveLength(1);
		const grouped = sidebarTabContextMenuItems(
			{ panel, group, api, event: new MouseEvent("contextmenu") },
			{
				vaultPath: vault.path,
				paperFolders: ["/vault/papers/paper"],
				labels: tabMenuLabels,
			},
		);
		expect(tabMenuLabelsOf(grouped)).toContain("Remove from Tab Group");

		const tabGroup = api.getTabGroups({ groupId: group.id })[0];
		const chipMenu = buildTabGroupChipContextMenuItems({
			tabGroup,
			group,
			api,
			dissolveLabel: "Dissolve Tab Group",
		});
		runTabMenuItem(chipMenu as TabContextMenuItem[], "Dissolve Tab Group");
		expect(api.getTabGroups({ groupId: group.id })).toHaveLength(0);
	} finally {
		registerPdfHandle(pdfId ?? "", null);
	}
});

it("hides tab actions the rail target cannot support", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.groups).toHaveLength(1));
	const browserId = await openOrActivateSidebarTarget({
		kind: "browser",
		url: "https://example.org/",
	});
	const panel = api.getPanel(browserId ?? "");
	if (!panel) throw new Error("Browser panel missing");
	const labels = tabMenuLabelsOf(
		sidebarTabContextMenuItems(
			{
				panel,
				group: panel.api.group,
				api,
				event: new MouseEvent("contextmenu"),
			},
			{
				vaultPath: vault.path,
				paperFolders: [],
				labels: tabMenuLabels,
			},
		),
	);
	expect(labels).toEqual(
		expect.arrayContaining([
			"Close",
			"Close Others",
			"Close All",
			"New Tab Group",
		]),
	);
	expect(labels).not.toEqual(
		expect.arrayContaining([
			"Open Notes",
			"Export Annotated PDF",
			"Copy path",
			"Move to Main Area",
		]),
	);
});

it("offers NOTES for an HTML paper tab in the rail menu", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.groups).toHaveLength(1));
	const htmlId = await openOrActivateSidebarTarget({
		kind: "html",
		vaultRelPath: "papers/paper/source/page.html",
	});
	const panel = api.getPanel(htmlId ?? "");
	if (!panel) throw new Error("HTML panel missing");
	const labels = tabMenuLabelsOf(
		sidebarTabContextMenuItems(
			{
				panel,
				group: panel.api.group,
				api,
				event: new MouseEvent("contextmenu"),
			},
			{
				vaultPath: vault.path,
				paperFolders: ["/vault/papers/paper"],
				labels: tabMenuLabels,
			},
		),
	);
	expect(labels).toEqual(
		expect.arrayContaining(["Open Notes", "Copy path", "Move to Main Area"]),
	);
	expect(labels).not.toContain("Export Annotated PDF");
});

it("drains a pre-mount open intent after restoring the saved tabs", async () => {
	openOrActivateSidebarTarget({ kind: "launcher" });
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() =>
		expect(api.activePanel?.api.component).toBe("launcher"),
	);
	expect(api.groups[0].panels.map((panel) => panel.api.component)).toEqual([
		"agent",
		"launcher",
	]);
	expect(
		(
			getCachedWorkspaceLayout(vault.path)?.sidebarDock as
				| { tabs?: unknown[] }
				| undefined
		)?.tabs,
	).toHaveLength(1);
});

it("skips missing files, falls back to the first surviving tab, and reuses it", async () => {
	const pdf = { kind: "pdf", vaultRelPath: "papers/paper.pdf" } as const;
	const html = { kind: "html", vaultRelPath: "report.html" } as const;
	localStorage.setItem(
		key,
		JSON.stringify({
			tabs: [
				{ viewId: "view-pdf", target: pdf },
				{ viewId: "view-html", target: html },
			],
			activeViewId: "view-html",
			expanded: false,
		}),
	);
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
		restoreTarget: async (target) => (target.kind === "html" ? null : target),
	});
	await vi.waitFor(() => expect(api.activePanel?.id).toBe("view-pdf"));
	expect(await openOrActivateSidebarTarget(pdf)).toBe("view-pdf");
	expect(api.panels).toHaveLength(1);
});

it("restores the last conversation separately from the active document tab", async () => {
	const first = {
		viewId: "view-agent-a",
		target: { kind: "agent", scopeId: "sidebar:a" },
	};
	const second = {
		viewId: "view-agent-b",
		target: { kind: "agent", scopeId: "sidebar:b" },
	};
	const pdf = {
		viewId: "view-pdf",
		target: { kind: "pdf", vaultRelPath: "paper.pdf" },
	};
	localStorage.setItem(
		key,
		JSON.stringify({
			tabs: [first, second, pdf],
			activeViewId: pdf.viewId,
			lastAgentViewId: first.viewId,
			expanded: false,
		}),
	);
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) => target.kind,
	});
	await vi.waitFor(() => expect(api.activePanel?.id).toBe(pdf.viewId));
	expect(sidebarChatState.getState().scopeId).toBe("sidebar:a");
});

it("opens, deduplicates, and tracks active Swarm tabs in the right sidebar", async () => {
	disconnect = connectSidebarDock(api, vault.path, {
		title: (target) =>
			target.kind === "swarm" ? `Swarm ${target.swarmId}` : target.kind,
	});
	const first = await openOrActivateSidebarTarget({
		kind: "swarm",
		swarmId: "sw-1",
	});
	expect(first).toBeTruthy();
	expect(sidebarSwarmState.getState().swarmId).toBe("sw-1");
	// Re-opening the same swarm activates the existing panel without duplicating it.
	expect(
		await openOrActivateSidebarTarget({ kind: "swarm", swarmId: "sw-1" }),
	).toBe(first);
	expect(
		api.panels.filter(
			(panel) =>
				(panel.params?.target as SidebarTarget | undefined)?.kind === "swarm",
		),
	).toHaveLength(1);
	// Opening a second swarm creates a separate tab and updates sidebarSwarmState.
	const second = await openOrActivateSidebarTarget({
		kind: "swarm",
		swarmId: "sw-2",
	});
	expect(second).not.toBe(first);
	expect(sidebarSwarmState.getState().swarmId).toBe("sw-2");
	// Switching back to a non-swarm tab clears active swarm state.
	await openOrActivateSidebarTarget({ kind: "files" });
	expect(sidebarSwarmState.getState().swarmId).toBeNull();
});
