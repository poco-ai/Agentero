import { notePaperFocus, track } from "@/lib/activity";
import { isZenVirtualPath } from "@/lib/agent/zen-path";
import { errorText } from "@/lib/core/error";
import {
	campaignIdFromDiskPath,
	campaignVirtualPath,
	EXPERIMENTS_VIRTUAL_PATH,
	isAnyLabVirtualPath,
	isExperimentsRoot,
} from "@/lib/experiments/path";
import { lifecycle } from "@/lib/lifecycle";
import {
	isPaperDirectory,
	isPaperNoteDocPath,
	isRemoteArxivPath,
	isUnderPaperAttachments,
	isUnderPapers,
	paperDirFromPath,
	type RemotePaperItem,
	remoteArxivPath,
	retainViewerSource,
	stageRemoteArxivPaper,
} from "@/lib/paper";
import {
	isLibraryVirtualPath,
	isTrashVirtualPath,
	LIBRARY_VIRTUAL_PATH,
	resolveLibraryScopePath,
	TRASH_VIRTUAL_PATH,
} from "@/lib/paper/api";
import { refreshLibrary, setLibraryScopePath } from "@/lib/paper/library-store";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import {
	isPlazaVirtualPath,
	type PlazaSource,
	plazaSourceForPath,
} from "@/lib/plaza";
import { loadSettings } from "@/lib/settings";
import { closeCurrentWindow } from "@/lib/shell/close-window";
import { closeTopOverlay } from "@/lib/shell/overlay-stack";
import { setLayoutMode, uiStore } from "@/lib/shell/ui-store";
import { type FileNode, joinVaultPath, vaultPathExists } from "@/lib/vault";
import {
	isVaultAgentRoot,
	isVaultSkillDirectory,
	skillMarkdownPath,
} from "@/lib/vault/agent-tree";
import {
	currentVaultSession,
	getVaultPath,
	refreshTree,
	setTreeSelectedPath,
	vaultStore,
} from "@/lib/vault/store";
import { toVaultRelative } from "@/lib/wiki";
import {
	cacheActiveTabBeforeDock,
	dockHandle,
} from "@/lib/workspace/dock-registry";
import {
	hasUnsavedChanges,
	needsSave,
	prepareLeave,
} from "@/lib/workspace/prepare-leave";
import {
	getActiveTabId,
	getTabs,
	setActiveTabId,
	setTabs,
	takeClosedTab,
	updateTab,
} from "@/lib/workspace/store";
import {
	isWritingPath,
	legacyWritingDirectory,
	resolveWritingTarget,
} from "@/lib/writing/project-target";
import { closeTab, showLibraryPanel } from "./close-tabs";
import {
	paperNotePaths,
	paperNotesDir,
	rememberPaperNote,
	resumePaperNote,
} from "./paper-notes";
import { remapWorkspacePaths } from "./remap-tabs";
import {
	invalidatePlaceholder,
	loadPlaceholderResources,
	pendingPlaceholderPath,
	refreshOpenPaperPdf,
} from "./resource-loading";
import {
	basenameOf,
	createNotesSplitPane,
	createPlaceholderTab,
	type DocTab,
	ensureFullLibraryTab,
	findCanonicalTab,
	findNotesPaneForPaper,
	findNotesPaneForReplacement,
	findTranslationPaneForPaper,
	findTranslationSourceId,
	insertPlaceholderTab,
	isCanonicalView,
	isPaperContentTab,
	normalizeTabPath,
	type OpenPlacement,
	paperReadingPlacements,
	type ReadingColumns,
	revokeTabMediaSources,
	splitPaneIdForPath,
	tabHasNotesSplit,
	tabIsPaperNoteDocument,
	tabIsPaperNotes,
	tabNotesEligible,
} from "./tabs";
import { type CenterViewMode, preferredModeForPath } from "./viewer";
import { openWritingPanel } from "./writing-navigation";

export { closePlazaTabs, closeTab, closeTabsUnderPath } from "./close-tabs";
export { syncRenamedPaperTabs, syncUpdatedPaperTabs } from "./remap-tabs";
export { refreshOpenPaperPdf } from "./resource-loading";
export {
	rememberWritingSource,
	writingPanelForRoot,
} from "./writing-navigation";

/**
 * Suppress companion-tab sync while we programmatically flip paper+NOTES
 * (avoids onActivePanelChange recursion).
 */
let readingSync = false;

/**
 * Anchors of the standard two-column reading layout, or null when the dock is
 * not showing exactly two side-by-side columns.
 */
function readingColumns(): ReadingColumns | null {
	return dockHandle()?.readingColumns() ?? null;
}

/**
 * Bring a paper body panel to front; if its NOTES panel is already open,
 * activate that tab in the notes column too (focus ends on the paper).
 */
export function activatePaperWithNotes(paperTab: DocTab): void {
	const notesPane = paperTab.notesPath
		? findNotesPaneForPaper(getTabs(), paperTab.notesPath)
		: null;
	const notesId = notesPane?.id ?? null;
	const notesOpen = notesId != null;
	readingSync = true;
	try {
		// Activate NOTES first so its group shows the matching tab; then paper
		// so focus/active id land on the body panel.
		if (notesOpen && notesId) {
			dockHandle()?.activatePanel(notesId, { skipSetGroupActive: true });
		}
		dockHandle()?.activatePanel(paperTab.id);
		if (
			uiStore.getState().layoutMode === "reading" &&
			!dockHandle()?.isMaximizedPanel?.()
		) {
			dockHandle()?.maximizeActivePanel?.();
		}
	} finally {
		queueMicrotask(() => {
			readingSync = false;
		});
	}
	// `activatePanel` does not set `syncingRef`, so the paper activation
	// reaches `handleActivePanelChange` and leaves focus on the body.
	cacheActiveTabBeforeDock(paperTab.id);
}

/** Paper folder whose body, translation, or notes pane is allowed to count. */
function readingPathForTab(tab: DocTab | null): string | null {
	if (!tab) return null;
	if (
		isLibraryVirtualPath(tab.path) ||
		isTrashVirtualPath(tab.path) ||
		isZenVirtualPath(tab.path) ||
		isAnyLabVirtualPath(tab.path) ||
		isRemoteArxivPath(tab.path) ||
		isPlazaVirtualPath(tab.path)
	) {
		return null;
	}
	if (tab.pane === "translation" || isPaperContentTab(tab)) return tab.path;
	if (tabIsPaperNoteDocument(tab)) {
		return paperDirFromPath(tab.notesPath ?? tab.path);
	}
	return null;
}

/** Path of the paper currently in front, if the active pane is one of its views. */
export function activeReadingPath(): string | null {
	const id = getActiveTabId();
	if (!id) return null;
	return readingPathForTab(getTabs().find((tab) => tab.id === id) ?? null);
}

/**
 * Dockview focus changed: keep paper body and NOTES columns in sync when
 * the user clicks a tab in either column.
 */
export function handleActivePanelChange(panelId: string | null): void {
	setActiveTabId(panelId);
	const activeTab = panelId
		? (getTabs().find((t) => t.id === panelId) ?? null)
		: null;
	// Feature popout windows follow the main dock's active document.
	void import("@/lib/workspace/workspace-broadcast").then(
		({ broadcastWorkspaceActive }) => {
			broadcastWorkspaceActive({
				path: activeTab?.path ?? null,
				vaultPath: getVaultPath(),
				paperTitle: activeTab?.paperMeta?.title ?? null,
			});
		},
	);
	if (!panelId || readingSync) {
		return;
	}
	const tab = activeTab;
	if (!tab) {
		notePaperFocus(null);
		return;
	}
	notePaperFocus(readingPathForTab(tab));
	// Remember which note of the paper the notes column last showed, so the
	// next "open notes" returns to it instead of the canonical NOTES.md.
	if (tabIsPaperNoteDocument(tab) && tab.notesPath) {
		rememberPaperNote(paperNotesDir(tab.notesPath), tab.path);
	}

	const tabs = getTabs();
	if (tab.pane === "translation") {
		const sourceId = findTranslationSourceId(tabs, tab.id);
		if (sourceId) {
			dockHandle()?.activatePanel(sourceId, {
				skipSetGroupActive: true,
				skipIfSameGroupAs: panelId,
			});
		}
	}

	if (isPaperContentTab(tab)) {
		const translation = findTranslationPaneForPaper(tabs, tab);
		const notesId = tab.notesPath
			? (findNotesPaneForPaper(tabs, tab.notesPath)?.id ?? null)
			: null;
		if (!translation && !notesId) return;
		readingSync = true;
		try {
			// 对照 keeps the translation beside the paper. Show the pair's
			// translation when switching papers instead of leaving the previous
			// paper's translation visible in the companion column.
			if (translation) {
				dockHandle()?.activatePanel(translation.id, {
					skipSetGroupActive: true,
					skipIfSameGroupAs: panelId,
				});
			}
			if (notesId) {
				dockHandle()?.activatePanel(notesId, {
					skipSetGroupActive: true,
					skipIfSameGroupAs: translation?.id ?? panelId,
				});
			}
			if (
				uiStore.getState().layoutMode === "reading" &&
				!dockHandle()?.isMaximizedPanel()
			) {
				dockHandle()?.maximizeActivePanel();
			}
		} finally {
			queueMicrotask(() => {
				readingSync = false;
			});
		}
		return;
	}

	if (tabIsPaperNotes(tab) && isCanonicalView(tab)) {
		const notesKey = normalizeTabPath(tab.path);
		const companion = getTabs().find(
			(t) =>
				isPaperContentTab(t) &&
				isCanonicalView(t) &&
				t.notesPath &&
				normalizeTabPath(t.notesPath) === notesKey,
		);
		if (companion) {
			dockHandle()?.activatePanel(companion.id, {
				skipSetGroupActive: true,
				skipIfSameGroupAs: panelId,
			});
		}
	}
}

const noteReplacements = new Map<string, symbol>();

type OpenTabOptions = {
	preferMode?: CenterViewMode;
	inactive?: boolean;
	/** Place relative to an existing panel (file-tree drop / NOTES). */
	placement?: OpenPlacement;
	/** Skip default paper→NOTES companion open. */
	skipDefaultNotes?: boolean;
	/** Open the NOTES companion even when autoOpenPaperNotes is off. */
	forceNotes?: boolean;
	/**
	 * Replace this notes panel in place instead of adding another tab.
	 * Used when the reading layout already shows a notes column and the
	 * user opens another note.
	 */
	replaceNotesPaneId?: string | null;
};

/**
 * Open a document panel. If already open → activate it (and companion NOTES).
 * Otherwise insert a placeholder, place in dockview (stack into the paper
 * column when one exists), load resources, and open NOTES into the notes
 * column (or create a right split for the first paper).
 */
export function openTab(path: string, opts?: OpenTabOptions): void {
	const id = !opts?.inactive && opts?.replaceNotesPaneId;
	if (id) {
		noteReplacements.delete(id);
		const from = getTabs().find((tab) => tab.id === id);
		if (
			from &&
			!findCanonicalTab(getTabs(), path) &&
			dockHandle()?.canActivatePanel(id) &&
			needsSave([id])
		) {
			const session = currentVaultSession();
			const ticket = Symbol();
			noteReplacements.set(id, ticket);
			void prepareLeave({ reason: "replace-view", viewIds: [id] }).then(
				(saved) => {
					if (noteReplacements.get(id) !== ticket) return;
					noteReplacements.delete(id);
					if (
						saved &&
						session.isActive() &&
						!hasUnsavedChanges([id]) &&
						getTabs().some(
							(tab) =>
								tab.id === id &&
								tab.path === from.path &&
								tab.mode === from.mode,
						)
					) {
						openPreparedTab(path, opts);
					}
				},
			);
			return;
		}
	}
	openPreparedTab(path, opts);
}

function openPreparedTab(path: string, opts?: OpenTabOptions): void {
	const existing = findCanonicalTab(getTabs(), path);
	if (existing) {
		if (opts?.inactive) return;
		const id = existing.id;
		// Sync paper + NOTES tabs when re-opening an already-mounted paper.
		if (
			existing.kind === "paper" &&
			(existing.mode === "pdf" || existing.mode === "html")
		) {
			const wantDefaultNotes =
				!opts?.skipDefaultNotes &&
				!opts?.placement &&
				Boolean(existing.notesPath) &&
				(opts?.forceNotes || loadSettings().autoOpenPaperNotes);
			if (wantDefaultNotes && !tabHasNotesSplit(getTabs(), existing)) {
				if (uiStore.getState().layoutMode !== "reading") {
					openTabNotes(existing.id);
				}
			}
			activatePaperWithNotes(existing);
			if (opts?.preferMode === "pdf") void refreshOpenPaperPdf(existing.path);
		} else {
			cacheActiveTabBeforeDock(id);
			dockHandle()?.activatePanel(id);
		}
		return;
	}

	const replaceId = opts?.inactive ? null : (opts?.replaceNotesPaneId ?? null);
	const candidate =
		replaceId != null
			? (getTabs().find((t) => t.id === replaceId) ?? null)
			: null;
	// Only replace a panel this dock can actually see; unreachable restored
	// panes fall back to a normal open.
	const replaced =
		candidate && dockHandle()?.canActivatePanel(candidate.id) === true
			? candidate
			: null;

	const beforeTabs = replaced
		? getTabs().filter((t) => t.id !== replaced.id)
		: getTabs();
	const { tabs: nextTabs, id: insertedId } = insertPlaceholderTab(
		beforeTabs,
		path,
		opts?.preferMode,
	);
	const placeholder =
		nextTabs.find((t) => t.id === insertedId) ??
		createPlaceholderTab(path, opts?.preferMode);

	// Paper bodies join the left column of an existing two-column reading layout;
	// otherwise free dock placement keeps multi-paper splits working. NOTES still
	// prefers the right (notes) column when present.
	const initialPlacement = replaced
		? null
		: (opts?.placement ??
			paperReadingPlacements(beforeTabs, {
				paperId: insertedId,
				activeId: getActiveTabId(),
				columns: readingColumns(),
			}).paper);

	const resources = loadPlaceholderResources(insertedId, path);
	setTabs(nextTabs);
	if (!opts?.inactive) cacheActiveTabBeforeDock(insertedId);
	if (replaced) {
		revokeTabMediaSources(replaced);
		dockHandle()?.remapPanel(replaced.id, placeholder);
		dockHandle()?.activatePanel(insertedId);
	} else if (opts?.inactive) {
		dockHandle()?.openPanel(placeholder, initialPlacement, { inactive: true });
	} else {
		dockHandle()?.openPanel(placeholder, initialPlacement);
	}

	void (async () => {
		const result = await resources;
		if (!result) return;
		const { res, patch } = result;
		// Paper default: NOTES in the notes column (or first-time right split).
		const wantDefaultNotes =
			!opts?.inactive &&
			!opts?.skipDefaultNotes &&
			!opts?.placement &&
			res.kind === "paper" &&
			Boolean(res.notesPath) &&
			(patch.mode === "pdf" || patch.mode === "html") &&
			(opts?.forceNotes || loadSettings().autoOpenPaperNotes);
		if (wantDefaultNotes && res.notesPath) {
			openNotesForPaper(insertedId, patch, path);
		}

		const vault = getVaultPath();
		if (res.didDownloadAssets && vault) {
			await refreshTree(vault, { quiet: true });
		}
		if (!isLibraryVirtualPath(path) && !isTrashVirtualPath(path)) {
			if (res.kind === "paper" && (res.mode === "pdf" || res.mode === "html")) {
				track("paper.open", { path, mode: res.mode });
			} else if (res.kind === "paper" || res.kind === "file") {
				track("note.open", { path, mode: res.mode });
			}
			if (res.kind === "paper") {
				void lifecycle.emit("paper:opened", {
					paperId: basenameOf(path),
					timestamp: Date.now(),
				});
			}
			if (!opts?.inactive || getActiveTabId() === insertedId) {
				notePaperFocus(
					res.kind === "paper" && (res.mode === "pdf" || res.mode === "html")
						? path
						: null,
				);
			}
		}
	})();
}

/**
 * Notes column panel for a paper, resuming the note the user read last.
 * Falls back to `NOTES.md` when there is no usable hint.
 */
export function createPaperNotesPane(tab: DocTab): DocTab | null {
	const notesPath = tab.notesPath;
	if (!notesPath) return null;
	const tree = vaultStore.getState().tree;
	return createNotesSplitPane(tab, resumePaperNote(notesPath, tree));
}

/**
 * Ensure the NOTES companion panel of paper tab `paperId` is open beside it.
 * `paperPatch`/`paperPath` come from a freshly loaded tab; without them the
 * patch is read from the current tab state (hydrate path).
 * The notes tab existing in state is not enough: after layout restore it may
 * live in a split pane / popout that `activatePanel` cannot bring beside this
 * paper — drop it from state and reopen via the reading placement so it
 * stacks into a visible notes column.
 */
function openNotesForPaper(
	paperId: string,
	paperPatch?: Partial<DocTab>,
	paperPath?: string,
): void {
	const tab = getTabs().find((t) => t.id === paperId);
	const notesPath = paperPatch?.notesPath ?? tab?.notesPath ?? null;
	if (!tab && !paperPath) return;
	const path = paperPath ?? tab?.path ?? "";
	const notesTab = notesPath
		? findNotesPaneForPaper(getTabs(), notesPath)
		: null;
	const notesId = notesTab?.id ?? null;
	const notesInDock = notesId
		? Boolean(dockHandle()?.canActivatePanel(notesId))
		: false;
	if (notesTab && notesInDock && notesId) {
		dockHandle()?.activatePanel(notesId, { skipSetGroupActive: true });
		dockHandle()?.activatePanel(paperId);
		if (
			uiStore.getState().layoutMode === "reading" &&
			!dockHandle()?.isMaximizedPanel?.()
		) {
			dockHandle()?.maximizeActivePanel?.();
		}
		return;
	}
	if (notesTab && notesId) {
		// Drop the unreachable panel from state so the reopen below can
		// register a fresh one under the same id.
		setTabs((prev) => prev.filter((t) => t.id !== notesId));
	}
	const paperLike = {
		...createPlaceholderTab(path, tab?.mode ?? "pdf", tab?.id ?? paperId),
		...(paperPatch ?? {}),
		...tab,
		notesPath,
	} as DocTab;
	const notesPane = createPaperNotesPane(paperLike);
	if (!notesPane) {
		return;
	}
	const { notes: notesPlacement } = paperReadingPlacements(getTabs(), {
		paperId,
		notesId: notesPane.id,
		activeId: getActiveTabId(),
		columns: readingColumns(),
	});
	setTabs((prev) => {
		if (prev.some((t) => t.id === notesPane.id)) return prev;
		return [...prev, notesPane];
	});
	dockHandle()?.openPanel(notesPane, notesPlacement);
	// Keep focus on the paper body after NOTES joins the right column.
	dockHandle()?.activatePanel(paperId);
	if (
		uiStore.getState().layoutMode === "reading" &&
		!dockHandle()?.isMaximizedPanel?.()
	) {
		dockHandle()?.maximizeActivePanel?.();
	}
}

/** ⇧⌘T — reopen the most recently closed panel that is not already open. */
export function reopenClosedTab(): void {
	for (let entry = takeClosedTab(); entry; entry = takeClosedTab()) {
		if (findCanonicalTab(getTabs(), entry.path)) continue;
		// A writing source reopens inside its project panel; a plain tab would
		// render a second source/PDF frame for the same project.
		if (entry.writingRoot) {
			openWritingSource(entry.path, entry.writingRoot);
			return;
		}
		openTab(entry.path, { preferMode: entry.mode });
		return;
	}
}

/** Cycle the active panel by dockview visual order (api.panels). */
export function cycleActiveTab(delta: number): void {
	dockHandle()?.cycleActive(delta);
}

/** Cycle tabs inside the active dock group only (the group's tab bar). */
export function cycleActiveGroupTab(delta: number): void {
	if (cycleSiblingPaperNote(delta)) return;
	dockHandle()?.cycleGroupTab(delta);
}

export function cloneTabForSplit(tab: DocTab, tabs: DocTab[]): DocTab {
	// Shallow copy shares pdfBytes; each viewer slices before the worker
	// transfer. Blob URLs are not created again, so this pane takes its own lease.
	retainViewerSource(tab.pdfUrl);
	retainViewerSource(tab.imageUrl);
	return {
		...tab,
		id: splitPaneIdForPath(
			tab.path,
			tabs.map((candidate) => candidate.id),
		),
		pane: "split",
	};
}

export function closeWindow(): void {
	closeCurrentWindow();
}

/**
 * ⌘W / File → Close:
 * 1. Top app overlay → dismiss.
 * 2. Else close the active dockview panel.
 * Sole full-library panel → close window.
 */
let lastCloseTabOrWindowAt = 0;

export function closeTabOrWindow(): void {
	const now = Date.now();
	if (now - lastCloseTabOrWindowAt < 80) return;
	lastCloseTabOrWindowAt = now;

	if (closeTopOverlay()) return;

	const list = getTabs();
	const activeId = getActiveTabId() ?? list[list.length - 1]?.id;
	const sole = list.length === 1 ? list[0] : null;
	if (sole && isLibraryVirtualPath(sole.path)) {
		closeWindow();
		return;
	}
	if (list.length > 0) {
		if (activeId) closeTab(activeId);
		return;
	}
	closeWindow();
}

function activeNotesTarget(): DocTab | null {
	const id = getActiveTabId();
	if (!id) return null;
	const tab = getTabs().find((t) => t.id === id);
	// NOTES may be toggled from paper PDF/HTML, or when NOTES panel itself is active.
	const paper =
		tab && tabNotesEligible(tab)
			? tab
			: getTabs().find(
					(t) =>
						tabNotesEligible(t) &&
						t.notesPath &&
						tab?.path &&
						normalizeTabPath(t.notesPath) === normalizeTabPath(tab.path),
				);
	return paper ?? tab ?? null;
}

/** Set the active paper's NOTES panel without touching other PDF tabs. */
export function setNotesSplit(
	open: boolean,
	opts: { preserveLayoutMode?: boolean } = {},
): void {
	if (!opts.preserveLayoutMode) setLayoutMode("custom");
	const target = activeNotesTarget();
	if (!target?.notesPath) return;
	const notesId =
		findNotesPaneForPaper(getTabs(), target.notesPath)?.id ?? null;
	const isOpen = tabHasNotesSplit(getTabs(), target);
	if (isOpen === open) return;
	if (!open) {
		if (!notesId) return;
		dockHandle()?.rememberNotesSplitWidth(target.id, notesId);
		closeTab(notesId, { remember: false });
		return;
	}
	if (dockHandle()?.isMaximizedPanel?.()) {
		dockHandle()?.exitMaximizedPanel?.();
	}
	if (!tabNotesEligible(target) && target.kind !== "paper") return;
	const notesPane = createPaperNotesPane(target);
	if (!notesPane) return;
	// Stack into the notes column when one exists; else first right split.
	const { notes: notesPlacement } = paperReadingPlacements(getTabs(), {
		paperId: target.id,
		notesId: notesPane.id,
		activeId: getActiveTabId(),
		columns: readingColumns(),
	});
	setTabs((prev) => {
		if (prev.some((t) => t.id === notesPane.id)) return prev;
		return [...prev, notesPane];
	});
	cacheActiveTabBeforeDock(notesPane.id);
	dockHandle()?.openPanel(notesPane, notesPlacement);
	if (notesPlacement?.direction === "right") {
		dockHandle()?.restoreNotesSplitWidth(target.id, notesPane.id);
	}
}

/** Toggle NOTES.md panel for the active paper (⌘\ / Layout menu). */
export function toggleNotesSplit(): void {
	const target = activeNotesTarget();
	if (!target) return;
	setNotesSplit(!tabHasNotesSplit(getTabs(), target));
}

/** Open (or focus) the NOTES.md panel of a paper body tab (tab context menu). */
export function openTabNotes(tabId: string): void {
	const target = getTabs().find((t) => t.id === tabId);
	if (!target?.notesPath || !tabNotesEligible(target)) return;
	const notesId =
		findNotesPaneForPaper(getTabs(), target.notesPath)?.id ?? null;
	if (dockHandle()?.isMaximizedPanel?.()) {
		dockHandle()?.exitMaximizedPanel?.();
	}
	if (notesId && tabHasNotesSplit(getTabs(), target)) {
		cacheActiveTabBeforeDock(notesId);
		dockHandle()?.activatePanel(notesId);
		return;
	}
	const notesPane = createPaperNotesPane(target);
	if (!notesPane) return;
	// Stack into the notes column when one exists; else first right split.
	const { notes: notesPlacement } = paperReadingPlacements(getTabs(), {
		paperId: target.id,
		notesId: notesPane.id,
		activeId: getActiveTabId(),
		columns: readingColumns(),
	});
	setTabs((prev) => {
		if (prev.some((t) => t.id === notesPane.id)) return prev;
		return [...prev, notesPane];
	});
	cacheActiveTabBeforeDock(notesPane.id);
	dockHandle()?.openPanel(notesPane, notesPlacement);
}

/**
 * Show another note of the same paper in the notes column that `fromPanelId`
 * fills, replacing it in place (same group, same width). Used by the notes-tab
 * switcher and by ⌃Tab when that column holds a single panel.
 */
export function switchPaperNote(fromPanelId: string, notePath: string): void {
	const from = getTabs().find((t) => t.id === fromPanelId) ?? null;
	if (!from) return;
	if (normalizeTabPath(from.path) === normalizeTabPath(notePath)) {
		noteReplacements.delete(fromPanelId);
		return;
	}
	openTab(notePath, {
		preferMode: preferredModeForPath(notePath),
		replaceNotesPaneId: fromPanelId,
	});
}

/**
 * ⌃Tab fallback for a one-panel notes column: walk the paper's other notes.
 * Returns false when the column holds real tabs (normal group cycling wins).
 */
function cycleSiblingPaperNote(delta: number): boolean {
	const id = getActiveTabId();
	const tab = id ? (getTabs().find((t) => t.id === id) ?? null) : null;
	if (!tab?.notesPath || !tabIsPaperNoteDocument(tab)) return false;
	if ((dockHandle()?.activeGroupPanelCount?.() ?? 0) > 1) return false;
	const paths = paperNotePaths(tab.notesPath, vaultStore.getState().tree);
	if (paths.length < 2) return false;
	const current = paths.findIndex(
		(path) => normalizeTabPath(path) === normalizeTabPath(tab.path),
	);
	if (current < 0) return false;
	const next = paths[(current + delta + paths.length) % paths.length];
	if (!next) return false;
	switchPaperNote(tab.id, next);
	return true;
}

/** File-tree "Open notes": reading layout with NOTES in the right column. */
export function openPaperNotes(paperDir: string): void {
	const abs = paperDir.replace(/\\/g, "/").replace(/\/+$/, "");
	const existing = findCanonicalTab(getTabs(), abs);
	if (existing && tabNotesEligible(existing)) {
		setTreeSelectedPath(abs);
		openTabNotes(existing.id);
		return;
	}
	setTreeSelectedPath(abs);
	openTab(abs, { preferMode: "pdf", forceNotes: true });
}

/** Open a paper folder in a tab: center PDF, right Notes (resolved on load).
 *  By default also selects/reveals the paper in the physical file tree. */
export function openPaper(
	paperDir: string,
	options?: { revealTree?: boolean },
): void {
	const abs = paperDir.replace(/\\/g, "/").replace(/\/+$/, "");
	if (options?.revealTree !== false) setTreeSelectedPath(abs);
	if (loadSettings().replaceCurrentTabOnOpenPaper) {
		const activeId = getActiveTabId();
		const activeTab = activeId
			? getTabs().find((t) => t.id === activeId)
			: null;
		if (
			activeTab &&
			!isLibraryVirtualPath(activeTab.path) &&
			!findCanonicalTab(getTabs(), abs)
		) {
			closeTab(activeTab.id, { remember: false });
		}
	}
	openTab(abs, { preferMode: "pdf" });
}

/** Open an arXiv Daily recommendation as a remote PDF preview (no local files). */
export function openRemoteArxivPaper(item: RemotePaperItem): void {
	stageRemoteArxivPaper(item);
	openTab(remoteArxivPath(item.arxivId), { preferMode: "pdf" });
}

/** Open any path with the mode inferred from its extension. */
export function openPath(absoluteOrDemoPath: string): void {
	const preferMode = preferredModeForPath(absoluteOrDemoPath);
	// Reading layout: a note clicked while a notes pane is open replaces that
	// pane instead of stacking another note tab in the same column. HTML only
	// counts for a note document — a paper folder opens as its body.
	const opensPaperNoteDoc =
		preferMode === "markdown" ||
		(preferMode === "html" &&
			isPaperNoteDocPath(
				absoluteOrDemoPath,
				paperDirFromPath(absoluteOrDemoPath),
			));
	const replaceNotes =
		opensPaperNoteDoc && isUnderPapers(absoluteOrDemoPath)
			? findNotesPaneForReplacement(getTabs(), getActiveTabId())
			: null;
	openTab(absoluteOrDemoPath, {
		preferMode,
		replaceNotesPaneId: replaceNotes?.id,
	});
}

/** Ensure the resident Library tab exists (no-op when already present). */
export function ensureLibraryTabPresent(): void {
	const ensured = ensureFullLibraryTab(getTabs());
	if (!ensured.inserted) return;
	setTabs(ensured.tabs);
	const library = ensured.tabs.find((tab) => tab.id === ensured.activeId);
	if (!library) return;
	showLibraryPanel(library, Boolean(getActiveTabId()));
}

/** Load resources for restored panels only when their dock group exposes them. */
export function hydratePlaceholderTabs(tabIds: readonly string[]): void {
	if (!isTauri() || !getVaultPath()) return;
	if (!getTabs().length) {
		ensureLibraryTabPresent();
		return;
	}
	for (const id of new Set(tabIds)) {
		const tab = getTabs().find((candidate) => candidate.id === id);
		// texCompiling panes are owned by the compile flow (openTexPdf fills
		// them itself); hydrating here would race the compile and swap the
		// shimmer for a cannotPreview error within milliseconds.
		if (
			!tab ||
			tab.loaded ||
			tab.texCompiling ||
			pendingPlaceholderPath(id) === tab.path
		) {
			continue;
		}
		// Paper ownership needs the tree: dotted folder names (e.g. arXiv IDs)
		// otherwise look like files and resolve to their parent org folder.
		if (vaultStore.getState().treeLoading && isUnderPapers(tab.path)) continue;
		void (async () => {
			const result = await loadPlaceholderResources(id, tab.path);
			if (!result) return;
			const { res, patch } = result;
			// The saved layout may have no companion for this paper.
			if (
				res.kind === "paper" &&
				(patch.mode === "pdf" || patch.mode === "html") &&
				res.notesPath &&
				loadSettings().autoOpenPaperNotes
			) {
				openNotesForPaper(id, patch, tab.path);
			}
		})();
	}
}

/**
 * After the vault tree finishes loading, some restored paper tabs may have been
 * misclassified as Library because `paperFolders` was still empty during the
 * first hydration. Reset those tabs to placeholders and hydrate them again.
 */
export function rehydrateMisclassifiedPaperTabs(): void {
	if (!isTauri() || !getVaultPath()) return;
	const { paperFolders } = vaultStore.getState();
	if (!paperFolders.length) return;

	const ids: string[] = [];
	for (const tab of getTabs()) {
		if (!tab.loaded || tab.kind !== "library") continue;
		if (
			isLibraryVirtualPath(tab.path) ||
			isTrashVirtualPath(tab.path) ||
			isPlazaVirtualPath(tab.path)
		) {
			continue;
		}
		if (!isUnderPapers(tab.path)) continue;
		if (paperDirFromPath(tab.path, paperFolders)) {
			ids.push(tab.id);
		}
	}
	if (!ids.length) return;

	for (const id of ids) invalidatePlaceholder(id);
	for (const id of ids) updateTab(id, { loaded: false });
	hydratePlaceholderTabs(ids);
}

/** Library tree node: full library scope, single Library tab. */
export function selectLibrary(): void {
	setTreeSelectedPath(LIBRARY_VIRTUAL_PATH);
	setLibraryScopePath(null);
	openTab(LIBRARY_VIRTUAL_PATH);
	void refreshLibrary();
}

export function selectTrash(): void {
	setTreeSelectedPath(TRASH_VIRTUAL_PATH);
	openTab(TRASH_VIRTUAL_PATH);
}

/** Sidebar root `experiments/`: the board surface, not the mirror folder. */
export function selectExperiments(): void {
	setTreeSelectedPath(EXPERIMENTS_VIRTUAL_PATH);
	openTab(EXPERIMENTS_VIRTUAL_PATH);
}

/** Open one Campaign workbench tab. */
export function selectCampaign(campaignId: string): void {
	const vpath = campaignVirtualPath(campaignId);
	setTreeSelectedPath(vpath);
	openTab(vpath);
}

/** Open one Plaza source panel (from its tree child row). */
export function openPlazaSource(source: PlazaSource): void {
	if (!loadSettings().plazaEnabled) return;
	setTreeSelectedPath(source.path);
	openTab(source.path);
}

/**
 * Org folder click: `papers/` folders focus the same Library tab filtered by
 * path prefix. Other folders (`notes/`, `.agents/`, `plans`, …) only keep the
 * tree selection so clicking them never steals the active view.
 */
export function openFolderLibrary(folderAbs: string): void {
	const abs = folderAbs.replace(/\\/g, "/").replace(/\/+$/, "");
	setTreeSelectedPath(abs);
	const vault = getVaultPath();
	const rel = vault
		? toVaultRelative(vault, abs)
				.replace(/\\/g, "/")
				.replace(/^\/+|\/+$/g, "")
		: "";
	const scope = resolveLibraryScopePath(rel || null);
	if (!scope) return;
	setLibraryScopePath(scope);
	// Reuse / focus the single full-library tab only.
	openTab(LIBRARY_VIRTUAL_PATH);
}

type FileTreeClickAction =
	| "select-library"
	| "select-trash"
	| "select-plaza"
	| "open-paper"
	| "open-skill"
	| "scope-library"
	| "open-path"
	| "noop";

/** Pure-rule decision for a file-tree click. */
function decideFileTreeClick(node: FileNode): FileTreeClickAction {
	if (isLibraryVirtualPath(node.path)) return "select-library";
	if (isTrashVirtualPath(node.path)) return "select-trash";
	if (isPlazaVirtualPath(node.path)) return "select-plaza";
	if (node.kind === "directory") {
		if (isPaperDirectory(node.path, node.children)) return "open-paper";
		if (isVaultSkillDirectory(getVaultPath(), node.path)) return "open-skill";
		return "scope-library";
	}
	if (node.kind === "file") return "open-path";
	return "noop";
}

export function openWritingSource(
	path: string,
	root: string,
	restoreSource = false,
) {
	openWritingPanel(openTab, path, root, restoreSource);
}

export function remapMovedWorkspacePaths(
	fromAbs: string,
	toAbs: string,
	fromRel: string,
	toRel: string,
) {
	const moved = remapWorkspacePaths(fromAbs, toAbs, fromRel, toRel);
	if (moved.length) hydratePlaceholderTabs(moved);
}

let writingSelectionRequest = 0;

/**
 * Resolve `path` to its writing project and open it through
 * {@link openWritingSource}. Falls back to a plain document tab when the path
 * is not part of a resolvable project (e.g. an unconfigured folder).
 */
export async function openWritingSourceAt(path: string): Promise<void> {
	const vault = getVaultPath();
	if (!vault || !isWritingPath(vault, path)) {
		openPath(path);
		return;
	}
	let project: Awaited<ReturnType<typeof resolveWritingTarget>>;
	try {
		project = await resolveWritingTarget(vault, path);
	} catch (error) {
		notifyError(errorText(error));
		return;
	}
	if (vault !== getVaultPath()) return;
	if (!project) {
		openPath(path);
		return;
	}
	openWritingSource(path, project.root, project.compiledPdf);
}

/** File-tree / project-row entry: open a project source, or restore it from PDF. */
export function openWritingFile(
	path: string,
	root: string,
	restoreSource = false,
): void {
	openWritingSource(path, root, restoreSource);
}

export function selectFileNode(node: FileNode): void {
	const request = ++writingSelectionRequest;
	const vault = getVaultPath();
	// The Agent root is a normal folder row: the label expands its skills and
	// the workspace is entered from the title-bar Agent card instead.
	if (vault && isVaultAgentRoot(vault, node.path)) {
		setTreeSelectedPath(node.path);
		return;
	}
	if (vault && isExperimentsRoot(vault, node.path)) {
		selectExperiments();
		return;
	}
	if (vault && node.kind === "directory") {
		const campaignId = campaignIdFromDiskPath(vault, node.path);
		if (campaignId) {
			// Only real campaigns (with campaign.json) open the workbench; plain
			// subfolders under experiments/ stay ordinary folders.
			void vaultPathExists(joinVaultPath(node.path, "campaign.json")).then(
				(exists) => {
					if (vault !== getVaultPath()) return;
					if (exists) selectCampaign(campaignId);
					else selectFileNodeNormally(node);
				},
			);
			return;
		}
	}
	if (
		vault &&
		normalizeTabPath(node.path) ===
			normalizeTabPath(joinVaultPath(vault, "thesis"))
	) {
		setTreeSelectedPath(node.path);
		return;
	}
	if (vault && isWritingPath(vault, node.path)) {
		setTreeSelectedPath(node.path);
		void resolveWritingTarget(vault, node.path, node.kind === "directory")
			.then((project) => {
				if (request !== writingSelectionRequest || vault !== getVaultPath())
					return;
				if (project && node.kind === "directory") {
					// Keep source folders selected so the sidebar + creates inside them.
					const directory =
						project.project?.directory ??
						legacyWritingDirectory(vault, node.path);
					if (
						!directory ||
						normalizeTabPath(directory) !== normalizeTabPath(node.path)
					)
						return;
				}
				if (project)
					openWritingFile(
						node.path,
						project.root,
						node.kind === "directory" || project.compiledPdf,
					);
				else selectFileNodeNormally(node);
			})
			.catch((error) => {
				if (request === writingSelectionRequest) notifyError(errorText(error));
			});
		return;
	}
	selectFileNodeNormally(node);
}

function selectFileNodeNormally(node: FileNode): void {
	switch (decideFileTreeClick(node)) {
		case "select-library":
			selectLibrary();
			return;
		case "select-trash":
			selectTrash();
			return;
		case "select-plaza": {
			if (!loadSettings().plazaEnabled) return;
			// The Plaza root is a plain folder; only source children open a tab.
			const source = plazaSourceForPath(node.path);
			if (source) openPlazaSource(source);
			return;
		}
		case "open-paper":
			openPaper(node.path);
			return;
		case "open-skill":
			openPath(skillMarkdownPath(node) ?? joinVaultPath(node.path, "SKILL.md"));
			return;
		case "scope-library": {
			const paperAbs = paperDirFromPath(
				node.path,
				vaultStore.getState().paperFolders,
			);
			// Folders inside `{paper}/attachments/` are files, not Library scopes.
			if (paperAbs && isUnderPaperAttachments(node.path, paperAbs)) {
				setTreeSelectedPath(node.path);
				return;
			}
			// Org / plain folders → in-place scope on the Library tab (no new tab).
			openFolderLibrary(node.path);
			return;
		}
		case "open-path":
			openPath(node.path);
			return;
		default:
			return;
	}
}
