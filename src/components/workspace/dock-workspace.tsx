/**
 * Side-effect import: dockview 7 registers optional modules
 * (ContextMenu, TabGroupChips, AdvancedDnD, Accessibility/keyboard dock)
 * only when the `dockview` package is evaluated. Importing `dockview-react`
 * alone can tree-shake that registration, leaving contextMenuService
 * undefined so tab right-click silently does nothing.
 */
import "dockview";

import {
	type DockviewApi,
	type DockviewDefaultTab,
	type DockviewDidDropEvent,
	type DockviewDndOverlayEvent,
	DockviewReact,
	type DockviewReadyEvent,
	type DockviewTabGroupColorEntry,
	type DockviewWillDropEvent,
	type GetTabContextMenuItemsParams,
	type GetTabGroupChipContextMenuItemsParams,
	type IDockviewPanelProps,
} from "dockview-react";
import { FileCode2 } from "lucide-react";
import {
	type ComponentProps,
	createContext,
	forwardRef,
	memo,
	useCallback,
	useContext,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { PaperTitle } from "@/components/paper/paper-title";
import { MathText } from "@/components/shared/math-text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { TexLiveStatusDot } from "@/components/viewer/texlive/tex-live-status";
import { DocView, type DocViewProps } from "@/components/workspace/doc-view";
import { DocumentTab } from "@/components/workspace/document-tab";
import { NoteNameInput } from "@/components/workspace/note-name-input";
import { PaperNoteSwitcher } from "@/components/workspace/paper-note-switcher";
import { PaperPathBar } from "@/components/workspace/paper-path-bar";
import {
	buildTabContextMenu,
	buildTabContextMenuItem,
	buildTabGroupChipContextMenuItems,
	type TabContextMenuItem,
	type TabContextMenuOptions,
} from "@/components/workspace/tab-context-menu";
import { AgenteroTabGroupChip } from "@/components/workspace/tab-group-chip";
import { workspaceTabIcon } from "@/components/workspace/tab-icon";
import {
	PaperDropTab,
	WorkspacePaperDrag,
} from "@/components/workspace/workspace-paper-drag";
import { useSelectionOverlayActive } from "@/hooks/use-selection-overlay";
import { errorText } from "@/lib/core/error";
import { displayPath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { installLayoutFlushListeners, registerLayoutFlush } from "@/lib/layout";
import { isLibraryVirtualPath, isTrashVirtualPath } from "@/lib/paper/api";
import { notifyError } from "@/lib/platform/notify";
import { isPlazaVirtualPath } from "@/lib/plaza/sources";
import { formatShortcutById } from "@/lib/shell/shortcuts";
import { setLayoutMode, uiStore } from "@/lib/shell/ui-store";
import { TAG_COLOR_IDS, tagSwatchStyle } from "@/lib/ui/tag-colors";
import { closeTab, openTexPdf } from "@/lib/workspace/actions";
import type { DockHandle } from "@/lib/workspace/dock-registry";
import {
	canMoveMainPanelToSidebar,
	canMoveSidebarPanelToMain,
	moveMainPanelToSidebar,
	moveSidebarPanelToMain,
	sidebarTargetForTab,
} from "@/lib/workspace/dock-transfer";
import {
	isCrossDockTransfer,
	registerDockTransfer,
} from "@/lib/workspace/dock-transfer-registry";
import { installDockviewDragSelectionGuard } from "@/lib/workspace/dockview-drag-selection";
import { installDockviewSashFrameLoop } from "@/lib/workspace/dockview-sash";
import { agenteroDockTheme } from "@/lib/workspace/dockview-theme";
import { moveDocToWindow } from "@/lib/workspace/leaf";
import {
	ensureLibraryTabFirst,
	isLibraryPanel,
} from "@/lib/workspace/library-tab-position";
import { createMarkdownResizeFreeze } from "@/lib/workspace/markdown-resize-freeze";
import {
	rememberNotesSplitWidth,
	restoreNotesSplitWidth,
} from "@/lib/workspace/notes-split-width";
import {
	noteRenameRequest,
	paperNoteRenameSeed,
	renamePaperNote,
	requestNoteRename,
} from "@/lib/workspace/paper-note-rename";
import { isMainPaperNote } from "@/lib/workspace/paper-notes";
import { settlePdfComparisons } from "@/lib/workspace/pdf-comparison-layout";
import {
	installResizeGesture,
	subscribeResizeGesture,
} from "@/lib/workspace/resize-gesture";
import { getTabs } from "@/lib/workspace/store";
import { readDraggedVaultPaths } from "@/lib/workspace/tab-dnd";
import {
	type DocTab,
	findNotesPaneForPaper,
	findTranslationSourceId,
	type ReadingColumns,
	type SplitDirection,
	tabIsPaperNoteDocument,
	tabIsPaperNotes,
	tabNotesEligible,
} from "@/lib/workspace/tabs";
import { isTexPath } from "@/lib/workspace/viewer";
import { pdfHandleFor } from "@/lib/workspace/viewer/pdf-viewer-registry";

import {
	addPanelWithPlacement,
	applyTabPanelMeta,
	translationCompanionAnchor as findTranslationCompanionPanel,
	isExternalPathDrag,
	isInternalDockDrag,
	readingColumnAnchors,
	reconcileAfterLayoutRestore,
	reconcilePanelMembership,
	resolveDropOverlayModel,
	toSplitDirection,
	visiblePanelIds,
} from "./dock-layout";

/** Grey + paper tag palette (same swatches as library tags). */
const TAB_GROUP_COLORS = ["grey", ...TAG_COLOR_IDS] as const;

/** Bounds for the tab rename field; the measured tab width is the default. */
const RENAME_MIN_WIDTH = 128;
const RENAME_MAX_WIDTH = 176;

/** Virtual rows and `agentero:` paths have no filesystem location to copy. */
function tabPathCopyable(tab: DocTab | null): tab is DocTab {
	if (!tab?.path) return false;
	if (
		tab.kind === "library" ||
		tab.kind === "trash" ||
		tab.kind === "plaza" ||
		tab.kind === "zen" ||
		tab.kind === "experiments"
	) {
		return false;
	}
	if (tab.path.startsWith("agentero:")) return false;
	if (
		isLibraryVirtualPath(tab.path) ||
		isTrashVirtualPath(tab.path) ||
		isPlazaVirtualPath(tab.path)
	) {
		return false;
	}
	return true;
}

export type WorkspaceExternalDrop = {
	paths: string[];
	direction: SplitDirection;
	referencePanelId: string | null;
};

/** Imperative API for App: open with placement, cycle focus (visual dockview order). */
export type DockWorkspaceHandle = DockHandle;

type WorkspaceCtx = {
	tabsById: Map<string, DocTab>;
	activePanelId: string | null;
	centerProps: Omit<DocViewProps, "tab" | "active" | "keepMounted">;
	keepMountedIds: Set<string>;
	onToggleHtmlMode: (panelId: string) => void;
	onClosePanel: (panelId: string) => void;
};

const WorkspaceContext = createContext<WorkspaceCtx | null>(null);

function useWorkspace(): WorkspaceCtx {
	const ctx = useContext(WorkspaceContext);
	if (!ctx) throw new Error("DockWorkspace context missing");
	return ctx;
}

function WorkspacePane(props: IDockviewPanelProps<{ panelId: string }>) {
	const immersiveReading = useStore(uiStore, (s) => s.immersiveReading);
	const { tabsById, activePanelId, centerProps, keepMountedIds } =
		useWorkspace();
	const panelId = props.params.panelId;
	const tab = tabsById.get(panelId) ?? null;
	if (!tab) {
		return <div className="h-full w-full bg-background" />;
	}
	const notesActive =
		tab.mode === "html" &&
		tab.notesPath != null &&
		activePanelId != null &&
		findNotesPaneForPaper([...tabsById.values()], tab.notesPath)?.id ===
			activePanelId;
	const focused = activePanelId === panelId;
	const active = focused || notesActive;
	return (
		<div
			data-workspace-view={panelId}
			className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
		>
			{!immersiveReading && tab.kind !== "agent" && (
				<PaperPathBar tab={tab} vaultPath={centerProps.vaultPath} />
			)}
			<DocView
				{...centerProps}
				tab={tab}
				active={active}
				keepMounted={keepMountedIds.has(tab.id)}
			/>
		</div>
	);
}

const components = { pane: WorkspacePane };

/** Restore headers hidden by older single-preview layouts. */
function syncProjectPreviewHeaders(api: DockviewApi) {
	const hidden = uiStore.getState().immersiveReading;
	for (const group of api.groups) {
		if (group.model.header.hidden !== hidden)
			group.model.header.hidden = hidden;
	}
}

function WorkspaceTab({
	api,
	containerApi: _containerApi,
	params: _params,
	onPointerDown,
	onPointerUp,
	onPointerLeave,
	tabLocation: _tabLocation,
	...rest
}: ComponentProps<typeof DockviewDefaultTab>) {
	const { t } = useTranslation("app");
	const { tabsById, activePanelId, onToggleHtmlMode, onClosePanel } =
		useWorkspace();
	const active = activePanelId === api.id;
	const [title, setTitle] = useState(api.title);
	const middleClickRef = useRef(false);
	const tab = tabsById.get(api.id) ?? null;
	// Library is the resident tab — no close affordance.
	const isLibrary = Boolean(tab && isLibraryVirtualPath(tab.path));
	// Only the paper body switches between its PDF and saved HTML views. A note
	// inside the paper folder that happens to be HTML has no PDF counterpart.
	const canToggleHtml =
		tab?.kind === "paper" &&
		tab.paperMeta?.type !== "html" &&
		Boolean(tab.htmlUrl) &&
		(tab.mode === "pdf" || tab.mode === "html");

	useEffect(() => {
		const disposable = api.onDidTitleChange((event) => setTitle(event.title));
		return () => disposable.dispose();
	}, [api]);

	const close = useCallback(() => onClosePanel(api.id), [api.id, onClosePanel]);
	const toggleHtml = useCallback(
		(event: React.MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();
			onToggleHtmlMode(api.id);
		},
		[api.id, onToggleHtmlMode],
	);
	const Icon = tab ? workspaceTabIcon(tab) : null;
	// Only an extra note may be renamed: the paper's canonical NOTES.md is
	// addressed by path everywhere, so its file name is not the user's to change.
	const canRename = Boolean(
		tab && tabIsPaperNoteDocument(tab) && !isMainPaperNote(tab.path),
	);
	const [renaming, setRenaming] = useState(false);
	// Tabs are content-sized, so hiding the trailing actions would shrink the
	// tab and shift its neighbours. Pin the width measured before editing, and
	// clamp it so the field can neither collapse nor outgrow the tab cap.
	const rootRef = useRef<HTMLDivElement>(null);
	const [renameWidth, setRenameWidth] = useState<number | null>(null);
	const beginRename = useCallback(() => {
		setRenameWidth(rootRef.current?.getBoundingClientRect().width ?? null);
		setRenaming(true);
	}, []);
	const renameRequested = useStore(
		noteRenameRequest,
		(s) => s.panelId === api.id,
	);
	useEffect(() => {
		if (!renameRequested) return;
		noteRenameRequest.setState({ panelId: null });
		beginRename();
	}, [renameRequested, beginRename]);

	return (
		<DocumentTab
			{...rest}
			ref={rootRef}
			data-panel-id={api.id}
			data-workspace-view={api.id}
			icon={Icon ? <Icon className="size-3.5" aria-hidden /> : undefined}
			onTitleDoubleClick={canRename ? beginRename : undefined}
			style={
				renaming && renameWidth != null
					? {
							...rest.style,
							width: renameWidth,
							// Bounds that contain the measured width, so the guards
							// never move the tab off its original size.
							minWidth: Math.min(renameWidth, RENAME_MIN_WIDTH),
							maxWidth: Math.max(renameWidth, RENAME_MAX_WIDTH),
						}
					: rest.style
			}
			title={
				renaming && tab ? (
					<span className="relative block w-full min-w-0">
						<span className="invisible block truncate">{title ?? ""}</span>
						<NoteNameInput
							className="absolute inset-0 h-full w-full"
							// From the path, not the resolved title: a freshly created
							// note opens as a placeholder whose notesPath is still null.
							initialName={paperNoteRenameSeed(tab.path)}
							ariaLabel={t("tabs.renameNoteAria", { name: title ?? "" })}
							onConfirm={async (name) => {
								await renamePaperNote(tab.path, name);
								setRenaming(false);
							}}
							onCancel={() => setRenaming(false)}
						/>
					</span>
				) : tab?.paperMeta ? (
					<PaperTitle text={title ?? ""} />
				) : (
					<MathText text={title ?? ""} />
				)
			}
			closeLabel={t("tabs.close", { title })}
			closeShortcut={active ? "closeTab" : undefined}
			onClose={renaming || isLibrary ? undefined : close}
			trailing={
				// While naming, the field takes the whole item: the trailing
				// actions and the close button would only eat its width.
				renaming ? undefined : (
					<>
						{tab && tabIsPaperNoteDocument(tab) ? (
							<PaperNoteSwitcher tab={tab} />
						) : null}
						{tab?.texLive ? (
							<TexLiveStatusDot
								rootPath={tab.texRoot ?? tab.path.replace(/\.pdf$/i, ".tex")}
							/>
						) : null}
						{canToggleHtml ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<button
										type="button"
										className="dv-default-tab-action"
										aria-label={
											tab?.mode === "pdf"
												? t("tabs.showHtml")
												: t("tabs.showPdf")
										}
										onPointerDown={(event) => {
											event.preventDefault();
											event.stopPropagation();
										}}
										onClick={toggleHtml}
									>
										<FileCode2 className="size-3.5" />
									</button>
								</TooltipTrigger>
								<TooltipContent side="bottom">
									{tab?.mode === "pdf" ? t("tabs.showHtml") : t("tabs.showPdf")}
								</TooltipContent>
							</Tooltip>
						) : null}
					</>
				)
			}
			onPointerDown={(event) => {
				middleClickRef.current = event.button === 1;
				onPointerDown?.(event);
			}}
			onPointerUp={(event) => {
				if (middleClickRef.current && event.button === 1 && !isLibrary) {
					close();
				}
				middleClickRef.current = false;
				onPointerUp?.(event);
			}}
			onPointerLeave={(event) => {
				middleClickRef.current = false;
				onPointerLeave?.(event);
			}}
		/>
	);
}

/** Alias preserves layout snapshots that stored tabComponent:"default". */
const tabComponents = { default: WorkspaceTab };

function isTabStripTextEntry(target: Element): boolean {
	if (target.closest("input, textarea")) return true;
	const editable = target.closest("[contenteditable]");
	return Boolean(
		editable && editable.getAttribute("contenteditable") !== "false",
	);
}

/**
 * Dockview 7.0.4's tablist closes the focused tab on bubble-phase
 * Delete/Backspace via `panel.api.close()`, before the save gate can run.
 * Capture the keys on the workspace root so that listener never sees them.
 */
function onWorkspaceTabCloseKey(event: KeyboardEvent): void {
	if (event.key !== "Delete" && event.key !== "Backspace") return;
	const target = event.target;
	if (!(target instanceof Element)) return;
	if (!target.closest('[role="tablist"]')) return;
	if (isTabStripTextEntry(target)) return;
	// Writing-project file tabs reuse the tab strip markup but are not Dockview
	// panels. Leave their keys alone; only a real panel id goes through closeTab.
	const panelId = target
		.closest(".dv-tab")
		?.querySelector("[data-panel-id]")
		?.getAttribute("data-panel-id");
	if (!panelId) return;
	event.preventDefault();
	event.stopPropagation();
	closeTab(panelId);
}

type DockWorkspaceProps = {
	tabs: DocTab[];
	activePanelId: string | null;
	/** Global dockview layout snapshot (null = rebuild from panel list). */
	layout: unknown | null;
	/** Panel ids whose heavyweight content (PDF viewer / Plate editor) stays mounted. */
	keepMountedIds: string[];
	centerProps: Omit<DocViewProps, "tab" | "active" | "keepMounted">;
	onActivePanelChange: (panelId: string | null) => void;
	onVisiblePanelIdsChange: (panelIds: string[]) => void;
	onClosePanel: (panelId: string) => void;
	onLayoutChange: (layout: unknown) => void;
	/** Switch an HTML-backed paper panel between its PDF and HTML views. */
	onToggleHtmlMode: (panelId: string) => void;
	/** Tab context menu: open the NOTES.md companion of a paper body panel. */
	onOpenNotesPanel?: (panelId: string) => void;
	/** File-tree path drop into a split zone (title-bar tabs gone — only paths). */
	onExternalDrop: (drop: WorkspaceExternalDrop) => void;
	className?: string;
};

/**
 * Global center workspace: one DockviewReact owns all open document panels.
 * Split, tab chrome, close, reorder, and layout persistence are native dockview.
 *
 * React owns document content (`tabs[]`) + active path for sidebars / Paper Info.
 * Open-with-placement and focus cycling go through the imperative handle.
 *
 * @see https://dockview.dev/docs/core/dnd/external
 */
export const DockWorkspace = memo(
	forwardRef<DockWorkspaceHandle, DockWorkspaceProps>(function DockWorkspace(
		{
			tabs,
			activePanelId,
			layout,
			keepMountedIds,
			centerProps,
			onActivePanelChange,
			onVisiblePanelIdsChange,
			onClosePanel,
			onLayoutChange,
			onToggleHtmlMode,
			onOpenNotesPanel,
			onExternalDrop,
			className,
		},
		ref,
	) {
		const { t } = useTranslation(["app", "viewer"]);
		const apiRef = useRef<DockviewApi | null>(null);
		useEffect(
			() =>
				uiStore.subscribe((state, previous) => {
					if (
						state.immersiveReading !== previous.immersiveReading &&
						apiRef.current
					) {
						syncProjectPreviewHeaders(apiRef.current);
					}
				}),
			[],
		);
		const workspaceRootRef = useRef<HTMLDivElement>(null);
		// Suspend dockview DnD while a floating selection overlay (toolbar or
		// ask card) is open — they can sit against the tab strip and a stray
		// drag would split the layout (#608).
		const selectionOverlayActive = useSelectionOverlayActive();
		const syncingRef = useRef(false);
		const layoutTimerRef = useRef<number | null>(null);
		const disposablesRef = useRef<{ dispose: () => void }[]>([]);
		const tabsRef = useRef(tabs);
		tabsRef.current = tabs;
		const layoutRef = useRef(layout);
		layoutRef.current = layout;
		const onCloseRef = useRef(onClosePanel);
		onCloseRef.current = onClosePanel;
		const onActiveRef = useRef(onActivePanelChange);
		onActiveRef.current = onActivePanelChange;
		const onVisibleRef = useRef(onVisiblePanelIdsChange);
		onVisibleRef.current = onVisiblePanelIdsChange;
		const onLayoutRef = useRef(onLayoutChange);
		onLayoutRef.current = onLayoutChange;
		const onToggleHtmlRef = useRef(onToggleHtmlMode);
		onToggleHtmlRef.current = onToggleHtmlMode;
		const onOpenNotesRef = useRef(onOpenNotesPanel);
		onOpenNotesRef.current = onOpenNotesPanel;
		const onDropRef = useRef(onExternalDrop);
		onDropRef.current = onExternalDrop;
		const activePanelIdRef = useRef(activePanelId);
		activePanelIdRef.current = activePanelId;
		const cachedReadingColumnsRef = useRef<ReadingColumns | null>(null);

		useEffect(() => {
			const root = workspaceRootRef.current;
			if (!root) return;
			// One gesture signal for every pane resize source: the sash hook below
			// reports divider drags, and the gesture's own root observer covers
			// shell rail drags and native window resizes (see resize-gesture.ts).
			const gesture = installResizeGesture(root);
			// A dragged divider re-runs the editor's container query every frame;
			// pin the query containers for the gesture so only the pane edges move.
			const freeze = createMarkdownResizeFreeze(root, gesture);
			const disposeSashLoop = installDockviewSashFrameLoop(root, {
				onSashDragBegin: gesture.begin,
				onSashDragEnd: gesture.end,
			});
			return () => {
				disposeSashLoop();
				freeze.dispose();
				gesture.dispose();
			};
		}, []);

		useEffect(() => {
			const root = workspaceRootRef.current;
			if (!root) return;
			root.addEventListener("keydown", onWorkspaceTabCloseKey, true);
			return () =>
				root.removeEventListener("keydown", onWorkspaceTabCloseKey, true);
		}, []);

		const tabGroupColors = useMemo<DockviewTabGroupColorEntry[]>(
			() =>
				TAB_GROUP_COLORS.map((id) => ({
					id,
					value:
						id === "grey"
							? "var(--muted-foreground)"
							: (tagSwatchStyle(id)?.backgroundColor ?? ""),
					label: t(`tabs.tabGroupColor.${id}` as const),
				})),
			[t],
		);

		const commitLiveLayout = useCallback((api: DockviewApi) => {
			if (uiStore.getState().immersiveReading || syncingRef.current) return;
			try {
				if (api.panels.length > 0) {
					const notesTab = tabsRef.current.find((t) => tabIsPaperNotes(t));
					if (notesTab) {
						const paperTab = tabsRef.current.find(
							(t) => !tabIsPaperNotes(t) && tabNotesEligible(t),
						);
						if (paperTab)
							rememberNotesSplitWidth(api, paperTab.id, notesTab.id);
					}
					onLayoutRef.current(api.toJSON());
				}
			} catch {
				// ignore
			}
		}, []);

		const scheduleLayoutSave = useCallback(
			(api: DockviewApi) => {
				if (layoutTimerRef.current != null) {
					window.clearTimeout(layoutTimerRef.current);
				}
				layoutTimerRef.current = window.setTimeout(() => {
					layoutTimerRef.current = null;
					if (syncingRef.current) {
						// Still mutating — try again after the batch settles.
						scheduleLayoutSave(api);
						return;
					}
					commitLiveLayout(api);
				}, 120);
			},
			[commitLiveLayout],
		);

		useEffect(() => {
			installLayoutFlushListeners();
			return registerLayoutFlush(() => {
				const api = apiRef.current;
				if (!api) return;
				if (layoutTimerRef.current != null) {
					window.clearTimeout(layoutTimerRef.current);
					layoutTimerRef.current = null;
				}
				commitLiveLayout(api);
			});
		}, [commitLiveLayout]);

		const publishVisiblePanels = useCallback((api: DockviewApi) => {
			onVisibleRef.current(visiblePanelIds(api));
		}, []);

		const endSync = useCallback(
			(api: DockviewApi) => {
				requestAnimationFrame(() => {
					syncingRef.current = false;
					if (
						uiStore.getState().layoutMode === "reading" ||
						uiStore.getState().immersiveReading
					) {
						if (!api.hasMaximizedGroup()) {
							const activeId = activePanelIdRef.current ?? api.activePanel?.id;
							const target =
								(activeId && api.getPanel(activeId)) ??
								api.panels.find((p) => {
									const t = tabsRef.current.find((tab) => tab.id === p.id);
									return t && !tabIsPaperNotes(t);
								}) ??
								api.activePanel;
							if (target) {
								api.maximizeGroup(target);
							}
						}
					} else if (api.hasMaximizedGroup()) {
						// Older layouts saved while a writing project auto-maximized
						// its group must not restore into hidden tab strips.
						api.exitMaximizedGroup();
					}
					onActiveRef.current(api.activePanel?.id ?? null);
					publishVisiblePanels(api);
					scheduleLayoutSave(api);
				});
			},
			[publishVisiblePanels, scheduleLayoutSave],
		);

		const keepSet = useMemo(() => new Set(keepMountedIds), [keepMountedIds]);

		const tabsById = useMemo(() => {
			const m = new Map<string, DocTab>();
			for (const t of tabs) m.set(t.id, t);
			return m;
		}, [tabs]);

		const ctx = useMemo<WorkspaceCtx>(
			() => ({
				tabsById,
				activePanelId,
				centerProps,
				keepMountedIds: keepSet,
				onToggleHtmlMode: (panelId) => onToggleHtmlRef.current(panelId),
				onClosePanel: (panelId) => onCloseRef.current(panelId),
			}),
			[tabsById, activePanelId, centerProps, keepSet],
		);

		/** onReady only: add missing / remove stale after restore. */
		const syncPanels = useCallback(
			(api: DockviewApi) => {
				syncingRef.current = true;
				try {
					reconcilePanelMembership(api, tabsRef.current);
				} finally {
					endSync(api);
				}
			},
			[endSync],
		);

		useImperativeHandle(
			ref,
			() => ({
				openPanel(tab, placement = null, options) {
					const api = apiRef.current;
					if (!api) return;
					const existing = api.getPanel(tab.id);
					if (existing) {
						if (!options?.inactive) existing.api.setActive();
						return;
					}
					syncingRef.current = true;
					try {
						const isBackgroundNote =
							api.hasMaximizedGroup() &&
							tabIsPaperNotes(tab) &&
							Boolean(placement && placement.direction === "within");
						addPanelWithPlacement(api, tab, placement, {
							inactive: Boolean(options?.inactive) || isBackgroundNote,
						});
					} finally {
						endSync(api);
					}
				},
				removePanel(panelId) {
					const api = apiRef.current;
					if (!api) return;
					const panel = api.getPanel(panelId);
					if (!panel) return;
					syncingRef.current = true;
					try {
						api.removePanel(panel);
					} finally {
						endSync(api);
					}
				},
				snapshotLayout() {
					const api = apiRef.current;
					return api ? api.toJSON() : null;
				},
				restoreLayout(layout) {
					const api = apiRef.current;
					if (!api) return;
					const tabs = getTabs();
					tabsRef.current = tabs;
					if (layout && typeof layout === "object") {
						syncingRef.current = true;
						try {
							api.fromJSON(layout as Parameters<DockviewApi["fromJSON"]>[0]);
							reconcileAfterLayoutRestore(api, tabs);
							endSync(api);
						} catch {
							api.clear();
							syncPanels(api);
						}
						return;
					}
					syncingRef.current = true;
					try {
						api.clear();
						reconcilePanelMembership(api, tabs);
					} finally {
						endSync(api);
					}
				},
				splitPanelRight(tab, referencePanelId) {
					const api = apiRef.current;
					if (!api) return;
					const existing = api.getPanel(tab.id);
					if (existing) {
						existing.api.setActive();
						return;
					}
					syncingRef.current = true;
					try {
						// Only split the reference group; leave every other column's
						// user-adjusted width untouched.
						addPanelWithPlacement(api, tab, {
							direction: "right",
							referencePanelId,
						});
					} finally {
						endSync(api);
					}
				},
				panelColumnWidth(panelId) {
					return apiRef.current?.getPanel(panelId)?.api.group.api.width ?? null;
				},
				remapPanel(previousPanelId, tab) {
					const api = apiRef.current;
					if (!api) return;
					const previous = api.getPanel(previousPanelId);
					if (!previous) return;
					if (previousPanelId === tab.id) {
						applyTabPanelMeta(previous, tab);
						return;
					}
					const activate = api.activePanel?.id === previousPanelId;
					syncingRef.current = true;
					try {
						const existing = api.getPanel(tab.id);
						if (!existing) {
							addPanelWithPlacement(api, tab, {
								direction: "within",
								referencePanelId: previousPanelId,
							});
						}
						api.removePanel(previous);
						if (activate) {
							api.getPanel(tab.id)?.api.setActive();
						}
					} finally {
						endSync(api);
					}
				},
				cycleActive(delta) {
					const api = apiRef.current;
					if (!api || api.panels.length < 2) return;
					const panels = api.panels;
					const cur = api.activePanel?.id;
					const idx = panels.findIndex((p) => p.id === cur);
					const base = Math.max(idx, 0);
					const nextIdx = (base + delta + panels.length) % panels.length;
					panels[nextIdx]?.api.setActive();
				},
				cycleGroupTab(delta) {
					const api = apiRef.current;
					const group = api?.activeGroup;
					if (!api || !group) return;
					// Only this group's tab bar: ⌥⌘→/← still walks the whole dock.
					const panels = group.panels;
					if (panels.length < 2) return;
					const cur = group.activePanel?.id;
					const idx = panels.findIndex((panel) => panel.id === cur);
					const base = Math.max(idx, 0);
					const next = panels[(base + delta + panels.length) % panels.length];
					next?.api.setActive();
				},
				activeGroupPanelCount() {
					return apiRef.current?.activeGroup?.panels.length ?? 0;
				},
				visiblePanelIds() {
					const api = apiRef.current;
					return api ? visiblePanelIds(api) : [];
				},
				activatePanel(panelId, options) {
					const api = apiRef.current;
					const panel = api?.getPanel(panelId);
					if (!api || !panel) return;
					if (
						options?.skipIfSameGroupAs &&
						panel.group === api.getPanel(options.skipIfSameGroupAs)?.group
					) {
						return;
					}
					if (
						options?.skipSetGroupActive ||
						(api.hasMaximizedGroup() && !panel.group.api.isMaximized())
					) {
						panel.group.model.openPanel(panel, { skipSetGroupActive: true });
					} else {
						panel.api.setActive();
					}
				},
				canActivatePanel(panelId) {
					return Boolean(apiRef.current?.getPanel(panelId));
				},
				maximizeActivePanel(panelId) {
					const api = apiRef.current;
					const activeId =
						panelId ?? activePanelIdRef.current ?? api?.activePanel?.id;
					const panel =
						(activeId && api?.getPanel(activeId)) ??
						api?.panels.find((p) => {
							const t = tabsRef.current.find((tab) => tab.id === p.id);
							return t && !tabIsPaperNotes(t);
						}) ??
						api?.activePanel;
					if (!api || !panel) return false;
					if (!api.hasMaximizedGroup()) api.maximizeGroup(panel);
					return true;
				},
				exitMaximizedPanel() {
					apiRef.current?.exitMaximizedGroup();
				},
				captureGroupSizes() {
					const api = apiRef.current;
					const root = workspaceRootRef.current;
					const width = api?.width;
					const height = api?.height;
					const sizes = api?.groups.map((group) => ({
						group,
						box: group.api.boundingBox,
					}));
					let frame = 0;
					let observer: ResizeObserver | undefined;
					let listener: { dispose: () => void } | undefined;
					const dispose = () => {
						cancelAnimationFrame(frame);
						observer?.disconnect();
						listener?.dispose();
					};
					const apply = () => {
						frame = 0;
						if (
							!api ||
							!root?.isConnected ||
							api.hasMaximizedGroup() ||
							width == null ||
							height == null
						)
							return;
						// Native fullscreen, rail expansion and the dock resize each settle
						// independently. Restore only in the original container geometry.
						if (
							Math.abs(api.width - width) > 2 ||
							Math.abs(api.height - height) > 2
						)
							return;
						dispose();
						for (const { group, box } of sizes ?? []) {
							if (box && api.groups.includes(group))
								group.api.setSize({ width: box.width, height: box.height });
						}
					};
					const schedule = () => {
						frame ||= requestAnimationFrame(apply);
					};
					return {
						dispose,
						restore() {
							if (!api || !root) return;
							observer = new ResizeObserver(schedule);
							observer.observe(root);
							listener = api.onDidLayoutChange(schedule);
							schedule();
						},
					};
				},
				isMaximizedPanel() {
					return apiRef.current?.hasMaximizedGroup() ?? false;
				},
				rememberNotesSplitWidth(paperId, notesId) {
					const api = apiRef.current;
					if (api) rememberNotesSplitWidth(api, paperId, notesId);
				},
				restoreNotesSplitWidth(paperId, notesId) {
					const api = apiRef.current;
					if (api) restoreNotesSplitWidth(api, paperId, notesId);
				},
				translationCompanionAnchor(sourcePanelId, direction) {
					const api = apiRef.current;
					return api
						? findTranslationCompanionPanel(
								api,
								tabsRef.current,
								sourcePanelId,
								direction,
							)
						: null;
				},
				readingColumns() {
					const api = apiRef.current;
					if (!api) return null;
					const resolved = readingColumnAnchors(
						api,
						cachedReadingColumnsRef.current,
						tabsRef.current,
					);
					if (resolved && !api.hasMaximizedGroup()) {
						cachedReadingColumnsRef.current = resolved;
					} else if (!resolved) {
						cachedReadingColumnsRef.current = null;
					}
					return resolved;
				},
			}),
			[endSync, syncPanels],
		);

		const onReady = useCallback(
			(event: DockviewReadyEvent) => {
				const api = event.api;
				apiRef.current = api;
				let settleFrame: number | null = null;
				const settleComparisons = () => {
					if (settleFrame !== null) cancelAnimationFrame(settleFrame);
					settleFrame = requestAnimationFrame(() => {
						settleFrame = null;
						if (syncingRef.current) return;
						const current = apiRef.current;
						if (!current) return;
						settlePdfComparisons(current, (panelId) => {
							const tab = tabsRef.current.find(
								(candidate) => candidate.id === panelId,
							);
							return tab?.pane === "translation"
								? findTranslationSourceId(tabsRef.current, panelId)
								: null;
						});
					});
				};
				const unsubscribeResize = subscribeResizeGesture((active) => {
					if (!active) settleComparisons();
				});

				disposablesRef.current = [
					{ dispose: registerDockTransfer("main", api.id) },
					{
						dispose() {
							unsubscribeResize();
							if (settleFrame !== null) cancelAnimationFrame(settleFrame);
						},
					},
					api.onWillDragPanel((e) => {
						if (isLibraryPanel(e.panel)) e.nativeEvent.preventDefault();
					}),
					api.onWillDragGroup((e) => {
						if (e.group.panels.some(isLibraryPanel)) {
							e.nativeEvent.preventDefault();
						}
					}),
					installDockviewDragSelectionGuard(
						workspaceRootRef.current as HTMLDivElement,
						api,
					),
					api.onUnhandledDragOver((e: DockviewDndOverlayEvent) => {
						// A drag started by the right rail: accept so the workspace
						// overlay appears and `onDidDrop` receives the transfer.
						const transfer = e.getData();
						if (isCrossDockTransfer(transfer, "main")) {
							if (
								transfer?.panelId &&
								canMoveSidebarPanelToMain(transfer.panelId)
							) {
								e.accept();
							}
							return;
						}
						if (!isExternalPathDrag(e.nativeEvent)) return;
						e.accept();
					}),
					// Veto overlay for unknown external drags (keep internal + path drops).
					api.onWillShowOverlay((e) => {
						if (
							e.kind === "tab" &&
							isLibraryPanel(e.panel) &&
							e.position === "left"
						) {
							e.preventDefault();
							return;
						}
						if (isInternalDockDrag(() => e.getData())) return;
						if (!isExternalPathDrag(e.nativeEvent)) {
							e.preventDefault();
						}
					}),
					api.onDidActivePanelChange((ev) => {
						if (syncingRef.current) return;
						onActiveRef.current(ev.panel?.id ?? null);
						publishVisiblePanels(api);
					}),
					api.onDidMaximizedGroupChange((event) => {
						if (!syncingRef.current) publishVisiblePanels(api);
						if (uiStore.getState().immersiveReading) return;
						if (event.isMaximized) {
							if (uiStore.getState().layoutMode !== "reading") {
								setLayoutMode("reading");
							}
						}
					}),
					api.onDidRemovePanel((panel) => {
						if (syncingRef.current) return;
						onCloseRef.current(panel.id);
					}),
					// Single layout-save path (debounce). Programmatic + user changes
					// (incl. tab-group rename / color / membership via toJSON).
					api.onDidLayoutChange(() => {
						ensureLibraryTabFirst(api);
						syncProjectPreviewHeaders(api);
						if (!syncingRef.current) publishVisiblePanels(api);
						scheduleLayoutSave(api);
					}),
				];

				// Restore layout as the sole geometry source; rebuild only on failure.
				const list = tabsRef.current;
				const snap = layoutRef.current;
				if (snap && typeof snap === "object") {
					syncingRef.current = true;
					try {
						api.fromJSON(snap as Parameters<DockviewApi["fromJSON"]>[0]);
						// fromJSON may restore older title/params/renderer; drop stale /
						// add missing panels.
						reconcileAfterLayoutRestore(api, list);
						endSync(api);
					} catch {
						api.clear();
						// syncPanels owns endSync
						syncPanels(api);
					}
				} else {
					syncPanels(api);
				}
				// Restored layouts keep the width they were saved at; align the
				// comparison before the first paint at the current width.
				settleComparisons();
			},
			[endSync, publishVisiblePanels, scheduleLayoutSave, syncPanels],
		);

		// Title + persist params + renderer channel (mode/path without full membership).
		// The writing panel keeps its id while its source path changes, so the
		// path belongs in the key: params must follow a source swap even when
		// two files share a basename.
		const metaKey = tabs
			.map(
				(t) =>
					`${t.id}:${t.path}:${t.title}:${t.mode}:${t.texRoot ?? ""}:${t.writingRoot ?? ""}:${t.agentSessionRef?.id ?? ""}`,
			)
			.join("|");
		useEffect(() => {
			void metaKey;
			const api = apiRef.current;
			if (!api) return;
			for (const tab of tabsRef.current) {
				const panel = api.getPanel(tab.id);
				if (!panel) continue;
				applyTabPanelMeta(panel, tab);
			}
			syncProjectPreviewHeaders(api);
			// Param updates (e.g. resolved title) don't emit onDidLayoutChange;
			// re-save so the next restore shows titles before hydration (#410).
			scheduleLayoutSave(api);
		}, [metaKey, scheduleLayoutSave]);

		useEffect(() => {
			return () => {
				if (layoutTimerRef.current != null) {
					window.clearTimeout(layoutTimerRef.current);
					layoutTimerRef.current = null;
				}
				for (const d of disposablesRef.current) d.dispose();
				disposablesRef.current = [];
				apiRef.current = null;
			};
		}, []);

		const handleExternalDrop = useCallback((e: DockviewDidDropEvent) => {
			const transfer = e.getData();
			if (transfer?.panelId && isCrossDockTransfer(transfer, "main")) {
				void moveSidebarPanelToMain({
					panelId: transfer.panelId,
					position: e.position,
					referencePanelId:
						e.panel?.id ??
						e.group?.activePanel?.id ??
						e.group?.panels[0]?.id ??
						null,
				});
				return;
			}
			if (!isExternalPathDrag(e.nativeEvent)) return;
			const native = e.nativeEvent;
			if (!(native instanceof DragEvent) || !native.dataTransfer) return;
			const paths = readDraggedVaultPaths(native.dataTransfer);
			if (!paths.length) return;
			const direction = toSplitDirection(e.position);
			const referencePanelId =
				e.panel?.id ??
				e.group?.activePanel?.id ??
				e.group?.panels[0]?.id ??
				null;
			onDropRef.current({ paths, direction, referencePanelId });
		}, []);

		/** Protect Library's first slot and reject unknown external payloads. */
		const handleWillDrop = useCallback((e: DockviewWillDropEvent) => {
			if (
				e.kind === "tab" &&
				isLibraryPanel(e.panel) &&
				e.position === "left"
			) {
				e.preventDefault();
				return;
			}
			if (isInternalDockDrag(() => e.getData())) return;
			if (!isExternalPathDrag(e.nativeEvent)) {
				e.preventDefault();
			}
		}, []);

		/**
		 * Tab right-click menu (dockview opt-in). Close actions + tab-group
		 * create/remove. Close requests go through workspace actions before removing panels.
		 */
		const getTabContextMenuItems = useCallback(
			({ panel, group, api }: GetTabContextMenuItemsParams) => {
				const tab = tabsRef.current.find((t) => t.id === panel.id) ?? null;
				const isLibraryPanel = (panelId: string) => {
					const found =
						tabsRef.current.find((candidate) => candidate.id === panelId) ??
						null;
					return Boolean(found && isLibraryVirtualPath(found.path));
				};
				const leadingItems: TabContextMenuItem[] = [];
				if (tab && tabIsPaperNoteDocument(tab) && !isMainPaperNote(tab.path)) {
					leadingItems.push(
						buildTabContextMenuItem({
							label: t("tabs.renameNote"),
							action: () => requestNoteRename(panel.id),
						}),
						"separator",
					);
				}
				if (onOpenNotesRef.current && tabNotesEligible(tab) && tab?.notesPath) {
					leadingItems.push(
						buildTabContextMenuItem({
							label: t("tabs.contextOpenNotes"),
							shortcut: formatShortcutById("splitPane"),
							action: () => onOpenNotesRef.current?.(panel.id),
						}),
						"separator",
					);
				}
				if (tab != null && isTexPath(tab.path) && !tab.writingRoot) {
					leadingItems.push(
						buildTabContextMenuItem({
							label: t("tabs.openTexPdf"),
							shortcut: formatShortcutById("splitPane"),
							action: () => {
								void openTexPdf(tab.path, { referencePanelId: panel.id });
							},
						}),
						"separator",
					);
				}
				const canMoveToWindow =
					tab != null &&
					tab.kind !== "library" &&
					tab.kind !== "trash" &&
					tab.kind !== "zen" &&
					tab.kind !== "agent" &&
					tab.kind !== "experiments" &&
					!isLibraryVirtualPath(tab.path) &&
					!isTrashVirtualPath(tab.path);
				let moveToMain: TabContextMenuOptions["moveToMain"];
				if (tab && centerProps.vaultPath) {
					const sidebarTarget = sidebarTargetForTab(tab, centerProps.vaultPath);
					if (sidebarTarget && canMoveMainPanelToSidebar(panel.id)) {
						moveToMain = {
							action: () => {
								void moveMainPanelToSidebar(panel.id);
							},
						};
					}
				}
				const handle = tab?.mode === "pdf" ? pdfHandleFor(panel.id) : null;
				return buildTabContextMenu({
					panel,
					group,
					api,
					leadingItems,
					panelPath: tabPathCopyable(tab) ? displayPath(tab.path) : null,
					labels: {
						copyPath: t("tabs.contextCopyPath"),
						copiedPath: t("tabs.copiedPath"),
						copyPathFailed: t("tabs.copyPathFailed"),
						openNotes: t("tabs.contextOpenNotes"),
						exportAnnotatedPdf: t("viewer:pdf.exportAnnotatedPdf"),
						moveToMain: t("tabs.contextMoveToSidebar"),
						moveToNewWindow: t("tabs.contextMoveToNewWindow"),
						close: t("tabs.contextClose"),
						closeOthers: t("tabs.contextCloseOthers"),
						closeAll: t("tabs.contextCloseAll"),
						createTabGroup: t("tabs.contextCreateTabGroup"),
						removeFromTabGroup: t("tabs.contextRemoveFromTabGroup"),
						defaultGroupName: t("tabs.tabGroupDefaultName"),
					},
					onClosePanel: (panelId) => onCloseRef.current(panelId),
					isPanelClosable: (panelId) => !isLibraryPanel(panelId),
					closeShortcut: formatShortcutById("closeTab"),
					moveToNewWindow:
						canMoveToWindow && tab
							? {
									action: () => {
										void moveDocToWindow(panel.id);
									},
								}
							: undefined,
					moveToMain,
					exportAnnotatedPdf: handle
						? {
								action: () => {
									handle
										.exportAnnotatedPdf()
										.catch((error: unknown) => notifyError(errorText(error)));
								},
							}
						: undefined,
				});
			},
			[t, centerProps.vaultPath],
		);

		const getTabGroupChipContextMenuItems = useCallback(
			({ tabGroup, group, api }: GetTabGroupChipContextMenuItemsParams) =>
				buildTabGroupChipContextMenuItems({
					tabGroup,
					group,
					api,
					dissolveLabel: t("tabs.tabGroupDissolve"),
				}),
			[t],
		);

		return (
			<WorkspaceContext.Provider value={ctx}>
				<div
					ref={workspaceRootRef}
					className={cn(
						"agentero-dockview agentero-dock-global h-full min-h-0 min-w-0 w-full",
						className,
					)}
				>
					<WorkspacePaperDrag workspaceRef={workspaceRootRef}>
						<DockviewReact
							className="h-full w-full"
							theme={agenteroDockTheme}
							components={components}
							tabComponents={tabComponents}
							defaultTabComponent={WorkspaceTab}
							disableFloatingGroups
							// Tauri WKWebView: HTML5 DnD is unreliable; pointer covers mouse+touch.
							// Floating/popout already disabled — no cross-window HTML5 drag needed.
							dndStrategy="pointer"
							// Floating selection overlays sit against the tab strip; freeze
							// tab/group drag while one is open so a stray drag cannot split (#608).
							disableDnd={selectionOverlayActive}
							dndEdges={{ size: { value: 24, type: "pixels" } }}
							dropOverlayModel={resolveDropOverlayModel}
							// Within-group tabs + between groups + Ctrl+M keyboard dock.
							// Orthogonal to App ⌥⌘←/→ which cycles all panels by visual order.
							keyboardNavigation
							tabGroupAccent="palette"
							tabGroupColors={tabGroupColors}
							tabGroupChipComponent={AgenteroTabGroupChip}
							leftHeaderActionsComponent={PaperDropTab}
							getTabContextMenuItems={getTabContextMenuItems}
							getTabGroupChipContextMenuItems={getTabGroupChipContextMenuItems}
							onReady={onReady}
							onWillDrop={handleWillDrop}
							onDidDrop={handleExternalDrop}
						/>
					</WorkspacePaperDrag>
				</div>
			</WorkspaceContext.Provider>
		);
	}),
);

DockWorkspace.displayName = "DockWorkspace";
