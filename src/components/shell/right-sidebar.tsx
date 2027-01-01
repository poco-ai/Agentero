import { startSidebarPdfSurface } from "@/lib/workspace/sidebar-pdf-surface";
/**
 * Right rail: Agent chat.
 * Subscribes to stores directly.
 */

import "dockview";

import { Command as CommandPrimitive } from "cmdk";
import {
	type DockviewDidDropEvent,
	DockviewReact,
	type DockviewReadyEvent,
	type DockviewTabGroupColorEntry,
	type GetTabContextMenuItemsParams,
	type GetTabGroupChipContextMenuItemsParams,
	type IDockviewPanelHeaderProps,
	type IDockviewPanelProps,
} from "dockview-react";
import {
	FolderOpen,
	Globe,
	MessageSquarePlus,
	NotebookPen,
	Plus,
	Search,
	Share2,
	SlidersHorizontal,
	SquareTerminal,
} from "lucide-react";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { contextPathIcon } from "@/components/agent/path-icon";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import { PaneHeader } from "@/components/shell/pane-header";
import { sidebarTabContextMenuItems } from "@/components/shell/sidebar-tab-menu";
import { Button } from "@/components/ui/button";
import { Command, CommandItem, CommandList } from "@/components/ui/command";
import { InputGroup, InputGroupAddon } from "@/components/ui/input-group";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { DocumentTab } from "@/components/workspace/document-tab";
import { NoteNameInput } from "@/components/workspace/note-name-input";
import { PaperNoteMenu } from "@/components/workspace/paper-note-switcher";
import { buildTabGroupChipContextMenuItems } from "@/components/workspace/tab-context-menu";
import { AgenteroTabGroupChip } from "@/components/workspace/tab-group-chip";
import { sidebarTabIcon } from "@/components/workspace/tab-icon";
import {
	AgentSessionScopeContext,
	useAgentScope,
} from "@/hooks/use-agent-scope";
import {
	useLibraryStore,
	useSettings,
	useSwarmStore,
	useUiStore,
	useVaultStore,
	useWorkspaceStore,
} from "@/hooks/use-app-stores";
import { useShortcutLabel } from "@/hooks/use-shortcut-label";
import { listAgents } from "@/lib/agent/api";
import type { ChatSessionHistoryItem } from "@/lib/agent/chat-state";
import { isDismissedAcpSession } from "@/lib/agent/history-title-cache";
import { sessionHistoryItem, sessionReference } from "@/lib/agent/session-ref";
import { swarmStore } from "@/lib/agent/swarm-store";
import { errorText } from "@/lib/core/error";
import { scheduleIdle } from "@/lib/core/idle";
import { basenameOf, toVaultRelative } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import {
	chromeLayoutStore,
	setBottomAgentView,
	setRightRailOpen,
} from "@/lib/layout";
import type { ApiError } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { LAUNCHER_SHORTCUTS } from "@/lib/shell/shortcuts";
import {
	type SidebarLauncherItemId,
	setLauncherItemPinned,
	sidebarLauncherPinsStore,
} from "@/lib/shell/sidebar-launcher-pins";
import { setAgentPanelMounted } from "@/lib/shell/ui-store";
import { TAG_COLOR_IDS, tagSwatchStyle } from "@/lib/ui/tag-colors";
import { joinVaultPath } from "@/lib/vault/path";
import { getVaultPath, vaultLoadGeneration } from "@/lib/vault/store";
import {
	sidebarBrowserUrl,
	supportsSidebarBrowser,
} from "@/lib/web-view/sidebar-browser-url";
import { searchWikiLinks, type WikiSearchCandidate } from "@/lib/wiki/api";
import { openCitation } from "@/lib/workspace/actions";
import {
	canMoveMainPanelToSidebar,
	moveMainPanelToSidebar,
} from "@/lib/workspace/dock-transfer";
import {
	isCrossDockTransfer,
	registerDockTransfer,
} from "@/lib/workspace/dock-transfer-registry";
import { installDockviewDragSelectionGuard } from "@/lib/workspace/dockview-drag-selection";
import { agenteroDockTheme } from "@/lib/workspace/dockview-theme";
import {
	noteRenameRequest,
	paperNoteRenameSeed,
	renamePaperNote,
} from "@/lib/workspace/paper-note-rename";
import { paperNotesDir } from "@/lib/workspace/paper-notes";
import { openSidebarCitation } from "@/lib/workspace/sidebar-citations";
import {
	collectSidebarSearchFiles,
	isGeneratedTranslationPdf,
	rankSidebarSearchFiles,
	readSidebarFile,
	restoreSidebarFile,
	sidebarLauncherFileTarget,
	sidebarPaperTitle,
} from "@/lib/workspace/sidebar-files";
import {
	newSidebarTab,
	sidebarLauncherNotesPath,
} from "@/lib/workspace/sidebar-tab-actions";
import {
	closeSidebarTab,
	connectSidebarDock,
	openOrActivateSidebarTarget,
	type SidebarAgentTarget,
	type SidebarPanelParams,
	sidebarExtraNotePath,
	switchSidebarPaperNote,
	updateSidebarAgentTarget,
} from "@/lib/workspace/sidebar-tabs";
import { createViewId } from "@/lib/workspace/tabs/model";

// The panel stays out of the first paint. Once the vault is open and the main
// thread is idle, mount it hidden so ACP warm runs as a background task
// without the user opening the rail.
const AGENT_PANEL_PREFETCH_DELAY_MS = 1500;
const TAB_GROUP_COLORS = ["grey", ...TAG_COLOR_IDS] as const;

const AgentPanel = lazy(() =>
	import("@/components/agent/agent-panel").then((m) => ({
		default: m.AgentPanel,
	})),
);

const SidebarFilePanel = lazy(() =>
	import("./sidebar-file-panel").then((module) => ({
		default: module.SidebarFilePanel,
	})),
);

const SidebarBrowserPanel = lazy(() =>
	import("./sidebar-browser-panel").then((module) => ({
		default: module.SidebarBrowserPanel,
	})),
);

const SidebarFilesPanel = lazy(() =>
	import("./sidebar-files-panel").then((module) => ({
		default: module.SidebarFilesPanel,
	})),
);

const SidebarGraphPanel = lazy(() =>
	import("./sidebar-graph-panel").then((module) => ({
		default: module.SidebarGraphPanel,
	})),
);

const SidebarTerminalPanel = lazy(() =>
	import("./sidebar-terminal-panel").then((module) => ({
		default: module.SidebarTerminal,
	})),
);

const SwarmSidePanePanel = lazy(() =>
	import("@/components/agent/swarm/swarm-side-pane").then((module) => ({
		default: module.SwarmSidePane,
	})),
);

function SidebarSwarm({
	api,
	params,
}: IDockviewPanelProps<SidebarPanelParams>) {
	const { t } = useTranslation("agent");
	const agentWindowOpen = useUiStore((s) => s.agentWindowOpen);
	const swarmId = params.target.kind === "swarm" ? params.target.swarmId : null;
	const swarmTitle = useSwarmStore((s) =>
		swarmId ? (s.swarms[swarmId]?.title ?? "") : "",
	);
	useEffect(() => {
		const nextTitle = swarmTitle.trim() || t("swarm.title");
		if (api.title !== nextTitle) api.setTitle(nextTitle);
	}, [api, swarmTitle, t]);
	return (
		<div data-sidebar-view={api.id} className="h-full min-h-0">
			<Suspense fallback={<Skeleton className="m-4 h-24" />}>
				<SwarmSidePanePanel
					swarmId={swarmId}
					embedded
					onClose={() => void closeSidebarTab(api.id)}
					onOpenSource={agentWindowOpen ? openSidebarCitation : openCitation}
				/>
			</Suspense>
		</div>
	);
}

function SidebarTerminal(props: IDockviewPanelProps<SidebarPanelParams>) {
	return (
		<Suspense fallback={<Skeleton className="m-4 h-16" />}>
			<SidebarTerminalPanel {...props} />
		</Suspense>
	);
}

function SidebarBrowser(props: IDockviewPanelProps<SidebarPanelParams>) {
	return (
		<Suspense fallback={<Skeleton className="m-4 h-8" />}>
			<SidebarBrowserPanel {...props} />
		</Suspense>
	);
}

function SidebarFile(props: IDockviewPanelProps<SidebarPanelParams>) {
	return (
		<Suspense fallback={<Skeleton className="m-4 h-16" />}>
			<SidebarFilePanel {...props} />
		</Suspense>
	);
}

function SidebarFiles(props: IDockviewPanelProps<SidebarPanelParams>) {
	return (
		<Suspense fallback={<Skeleton className="m-4 h-16" />}>
			<SidebarFilesPanel {...props} />
		</Suspense>
	);
}

function SidebarGraph(props: IDockviewPanelProps<SidebarPanelParams>) {
	return (
		<Suspense fallback={<Skeleton className="m-4 h-16" />}>
			<SidebarGraphPanel {...props} />
		</Suspense>
	);
}

function mountAgentPanelWhenLoaded(): void {
	void import("@/components/agent/agent-panel").then(() => {
		setAgentPanelMounted(true);
	});
}

/** Run after the rail's width change has been painted. */
function afterRailPaint(run: () => void): () => void {
	if (typeof requestAnimationFrame !== "function") {
		const timer = setTimeout(run, 32);
		return () => clearTimeout(timer);
	}
	let second = 0;
	const first = requestAnimationFrame(() => {
		second = requestAnimationFrame(run);
	});
	return () => {
		cancelAnimationFrame(first);
		if (second) cancelAnimationFrame(second);
	};
}

function onOpenAgentSettings(): void {
	openSettingsWindow("agent");
}

/** Holds the rail's shape until the heavy panel mounts on a later frame. */
function AgentRailShell({ title }: { title: string }) {
	return (
		<section
			className="flex h-full min-h-0 select-none flex-col bg-sidebar"
			aria-label={title}
			aria-busy="true"
		>
			<PaneHeader>
				<span className="truncate font-medium">{title}</span>
			</PaneHeader>
			<div className="flex min-h-0 flex-1 flex-col gap-3 px-3 py-4">
				<Skeleton className="h-3 w-2/3" />
				<Skeleton className="h-3 w-full" />
				<Skeleton className="h-3 w-5/6" />
			</div>
			<div className="shrink-0 border-t px-3 py-3">
				<Skeleton className="h-16 w-full" />
			</div>
		</section>
	);
}

function useBottomAgentId() {
	return useStore(chromeLayoutStore, ({ overlays, chrome }) =>
		overlays.immersive || chrome.readingMaximized || overlays.agentWindow
			? undefined
			: overlays.bottomAgent?.viewId,
	);
}

function SidebarAgent(props: IDockviewPanelProps<SidebarPanelParams>) {
	const { api, params } = props;
	const { t } = useTranslation(["app"]);
	const rightSidebarOpen = useUiStore(
		(s) => s.rightSidebarOpen || s.rightRailSlidingOut,
	);
	const agentWindowOpen = useUiStore((s) => s.agentWindowOpen);
	const agentPanelMounted = useUiStore((s) => s.agentPanelMounted);
	const featurePoppedOut = useUiStore((s) => s.featurePoppedOut);
	const [initialTarget] = useState(params.target as SidebarAgentTarget);
	// Registry-owned store: a cross-dock move re-mounts the same session.
	const scope = useAgentScope(initialTarget.scopeId);
	// Load history only for a fresh store. A moved panel already holds the
	// transcript, and re-opening the session would reset its live state.
	const [historyItem, setHistoryItem] = useState(() =>
		initialTarget.sessionRef && scope.store.getState().sessions.length === 0
			? sessionHistoryItem(initialTarget.sessionRef)
			: null,
	);
	const [failedHistory, setFailedHistory] =
		useState<ChatSessionHistoryItem | null>(null);
	const [visible, setVisible] = useState(api.isVisible);
	const agentId = useRef(
		initialTarget.agentId ?? initialTarget.sessionRef?.agentId,
	);
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const vaultFilePaths = useVaultStore((s) => s.vaultFilePaths);
	const vaultDirPaths = useVaultStore((s) => s.vaultDirPaths);
	const vaultPaperPaths = useVaultStore((s) => s.vaultPaperPaths);
	const paperMetaByRelPath = useLibraryStore((s) => s.paperMetaByRelPath);
	const paperTreeLabelMode = useSettings((s) => s.paperTreeLabelMode);
	const selectedPath = useWorkspaceStore(
		(s) => s.tabs.find((tab) => tab.id === s.activeTabId)?.path ?? null,
	);
	const selectedPaperTitle = useWorkspaceStore(
		(s) =>
			s.tabs.find((tab) => tab.id === s.activeTabId)?.paperMeta?.title ?? null,
	);

	useEffect(() => {
		const subscription = api.onDidVisibilityChange(({ isVisible }) =>
			setVisible(isVisible),
		);
		return () => subscription.dispose();
	}, [api]);
	useEffect(
		() =>
			scope.store.subscribe((state, previous) => {
				const old = previous.sessions.find(
					(session) => session.id === previous.activeTabId,
				);
				const current = state.sessions.find(
					(session) => session.id === state.activeTabId,
				);
				if (
					old === current ||
					JSON.stringify(sessionReference(old)) ===
						JSON.stringify(sessionReference(current))
				)
					return;
				updateSidebarAgentTarget(api.id, {
					kind: "agent",
					scopeId: scope.scopeId,
					sessionRef: sessionReference(current),
					agentId: agentId.current,
				});
			}),
		[api.id, scope],
	);
	const onAgentChange = useCallback(
		({ id }: { id: string }) => {
			agentId.current = id;
			const state = scope.store.getState();
			const sessionRef =
				sessionReference(
					state.sessions.find((session) => session.id === state.activeTabId),
				) ?? (historyItem ? sessionReference(historyItem) : undefined);
			updateSidebarAgentTarget(api.id, {
				kind: "agent",
				scopeId: scope.scopeId,
				agentId: id,
				sessionRef,
			});
		},
		[api.id, historyItem, scope],
	);

	// Singleton feature windows own the surface — do not also host in the rail.
	const agentInWindow =
		scope.scopeId === null && Boolean(featurePoppedOut.agent);
	const bottomAgentId = useBottomAgentId();
	const bottom = bottomAgentId === api.id;
	const agentVisible =
		!agentInWindow && (bottom || (rightSidebarOpen && visible));
	const railSlot = useRef<HTMLDivElement>(null);
	const chatView = useRef<HTMLDivElement>(null);
	// A portal must keep its container identity. Changing the portal target
	// remounts the composer and drops local images and an in-flight turn.
	const [host] = useState(() => document.createElement("div"));
	useLayoutEffect(() => {
		const slot = bottom
			? document.getElementById("bottom-agent-host")
			: railSlot.current;
		if (!slot) return;
		host.className = bottom
			? "agent-bottom-dock pointer-events-auto flex w-[680px] max-w-full min-h-0 flex-col justify-end overflow-clip rounded-[24px] bg-card shadow-xl ring-1 ring-(--hairline)"
			: "h-full min-h-0";
		slot.append(host);
		const view = chatView.current;
		if (!bottom || !view) return () => host.remove();

		// Keep the content intrinsically sized. Only the surrounding frame
		// interpolates, so wrapping, queued items and replies share one motion.
		const observer = new ResizeObserver(([entry]) => {
			host.style.height = `${entry.contentRect.height}px`;
		});
		observer.observe(view);
		return () => {
			observer.disconnect();
			host.remove();
			host.style.removeProperty("height");
		};
	}, [bottom, host]);

	function togglePosition() {
		api.setActive();
		setBottomAgentView(bottom ? null : api.id);
		if (bottom) setRightRailOpen(true, { preservePreset: true });
	}

	// Vault open and idle: load the panel in the background, rail still closed.
	useEffect(() => {
		if (!vaultPath || agentPanelMounted || agentInWindow) return;
		let cancelIdle = () => {};
		const timer = window.setTimeout(() => {
			cancelIdle = scheduleIdle(mountAgentPanelWhenLoaded, 4000);
		}, AGENT_PANEL_PREFETCH_DELAY_MS);
		return () => {
			window.clearTimeout(timer);
			cancelIdle();
		};
	}, [vaultPath, agentPanelMounted, agentInWindow]);

	// Opened before the idle mount finished: mount after this width paints.
	useEffect(() => {
		if (!agentVisible || agentPanelMounted) return;
		return afterRailPaint(() => setAgentPanelMounted(true));
	}, [agentVisible, agentPanelMounted]);

	const onOpenHistoryHandled = useCallback(() => setHistoryItem(null), []);
	const onOpenHistoryError = useCallback(
		(item: ChatSessionHistoryItem, error: unknown) => {
			const code = (error as ApiError | null)?.code;
			if (
				initialTarget.sessionRef?.id === item.id &&
				(code === "agent_not_found" ||
					code === "session_not_found" ||
					/\b(?:session|thread)(?:\s+\S+)?\s+(?:not found|does not exist)\b/i.test(
						errorText(error),
					))
			) {
				void closeSidebarTab(api.id);
			} else setFailedHistory(item);
		},
		[api.id, initialTarget.sessionRef?.id],
	);

	const agentTitle = t("labels.agent");
	const showShell = agentVisible && !agentPanelMounted;

	return (
		<AgentSessionScopeContext.Provider value={scope}>
			<div ref={railSlot} className="h-full min-h-0">
				{bottom && rightSidebarOpen && visible && (
					<SidebarLauncher {...props} />
				)}
			</div>
			{createPortal(
				<div
					ref={chatView}
					data-sidebar-view={api.id}
					className={
						bottom
							? "max-h-[calc(100dvh-4rem)] shrink-0 overflow-auto"
							: "h-full min-h-0"
					}
				>
					{showShell ? <AgentRailShell title={agentTitle} /> : null}
					{/* Keep AgentPanel alive when switching rail tabs, but never while
			    the agent singleton window is open. */}
					{!agentInWindow && agentPanelMounted && (
						<div className={cn("h-full min-h-0", !agentVisible && "hidden")}>
							<Suspense fallback={<AgentRailShell title={agentTitle} />}>
								<AgentPanel
									bottomDock={bottom}
									onToggleDock={
										agentWindowOpen || (bottomAgentId && !bottom)
											? undefined
											: togglePosition
									}
									vaultPath={vaultPath}
									selectedPath={selectedPath}
									selectedPaperTitle={selectedPaperTitle}
									vaultFilePaths={vaultFilePaths}
									vaultDirectoryPaths={vaultDirPaths}
									vaultPaperPaths={vaultPaperPaths}
									paperMetaByRelPath={paperMetaByRelPath}
									paperTreeLabelMode={paperTreeLabelMode}
									className="min-h-0 h-full"
									initialAgentId={
										initialTarget.agentId ?? initialTarget.sessionRef?.agentId
									}
									openHistoryItem={historyItem}
									onOpenHistoryHandled={onOpenHistoryHandled}
									onOpenHistoryError={onOpenHistoryError}
									headerActions={
										failedHistory ? (
											<Button
												type="button"
												variant="ghost"
												size="sm"
												onClick={() => {
													setHistoryItem(failedHistory);
													setFailedHistory(null);
												}}
											>
												{t("sidebarTabs.retry")}
											</Button>
										) : undefined
									}
									onAgentChange={onAgentChange}
									restoringHistory={Boolean(historyItem)}
									suppressHistoryImport={scope.scopeId !== null}
									title={agentTitle}
									onOpenAgentSettings={onOpenAgentSettings}
									onOpenSource={
										agentWindowOpen ? openSidebarCitation : openCitation
									}
								/>
							</Suspense>
						</div>
					)}
				</div>,
				host,
			)}
		</AgentSessionScopeContext.Provider>
	);
}

function SidebarTab({
	api,
	params,
}: IDockviewPanelHeaderProps<SidebarPanelParams>) {
	const { t } = useTranslation(["app", "viewer", "agent"]);
	const [title, setTitle] = useState(api.title);
	const vaultPath = useVaultStore((store) => store.vaultPath);
	const parked = useBottomAgentId() === api.id;
	const target = parked ? { kind: "launcher" as const } : params.target;
	const renamePath = vaultPath && sidebarExtraNotePath(vaultPath, params);
	// Canonical note of the paper this tab shows, when it is a paper note tab.
	const notesPath =
		target.kind === "notes" ? (params.paperNotes ?? null) : null;
	const notePath =
		target.kind === "notes" && vaultPath
			? joinVaultPath(vaultPath, target.vaultRelPath)
			: null;
	const paperTitle = useLibraryStore((store) => {
		if (!notesPath || !vaultPath) return "";
		const title = store.paperMetaByRelPath
			.get(toVaultRelative(vaultPath, paperNotesDir(notesPath)))
			?.title?.trim();
		return title || basenameOf(paperNotesDir(notesPath));
	});
	const root = useRef<HTMLDivElement>(null);
	const [renameWidth, setRenameWidth] = useState<number | null>(null);
	const renaming = renamePath && renameWidth !== null;
	const beginRename = useCallback(() => {
		if (renamePath && root.current)
			setRenameWidth(root.current.getBoundingClientRect().width);
	}, [renamePath]);
	const renameRequested = useStore(
		noteRenameRequest,
		(s) => s.panelId === api.id,
	);
	useEffect(() => {
		if (!renameRequested) return;
		noteRenameRequest.setState({ panelId: null });
		beginRename();
	}, [renameRequested, beginRename]);
	const pdfTitle = useLibraryStore((store) =>
		target.kind === "pdf"
			? ((!isGeneratedTranslationPdf(target.vaultRelPath)
					? sidebarPaperTitle(target.vaultRelPath, store.paperMetaByRelPath)
					: undefined) ?? basenameOf(target.vaultRelPath))
			: undefined,
	);
	const label = pdfTitle
		? target.kind === "pdf" && target.pane === "translation"
			? t("viewer:pdf.translation.tabTitle", { title: pdfTitle })
			: pdfTitle
		: parked
			? t("sidebarTabs.newTab")
			: title;
	useEffect(() => {
		const subscription = api.onDidTitleChange(({ title }) => setTitle(title));
		setTitle(api.title);
		return () => subscription.dispose();
	}, [api]);
	useEffect(() => {
		if (pdfTitle && label && api.title !== label) api.setTitle(label);
	}, [api, pdfTitle, label]);
	const Icon = sidebarTabIcon(target);
	return (
		<DocumentTab
			ref={root}
			data-sidebar-view={api.id}
			icon={<Icon className="size-3.5" aria-hidden />}
			onTitleDoubleClick={renamePath ? beginRename : undefined}
			style={
				renaming
					? { width: renameWidth, minWidth: renameWidth, maxWidth: renameWidth }
					: undefined
			}
			title={
				renaming ? (
					<span className="relative block w-full min-w-0">
						<span className="invisible block truncate">{label}</span>
						<NoteNameInput
							className="absolute inset-0 h-full w-full"
							initialName={paperNoteRenameSeed(renamePath)}
							ariaLabel={t("tabs.renameNoteAria", { name: label })}
							onConfirm={async (name) => {
								await renamePaperNote(renamePath, name);
								setRenameWidth(null);
							}}
							onCancel={() => setRenameWidth(null)}
						/>
					</span>
				) : (
					label
				)
			}
			trailing={
				!renaming && notesPath && notePath ? (
					<PaperNoteMenu
						notesPath={notesPath}
						currentPath={notePath}
						paperTitle={paperTitle}
						markdownOnly
						onSelect={(path) => void switchSidebarPaperNote(api.id, path)}
					/>
				) : undefined
			}
			closeLabel={t("tabs.close", { title: label })}
			onClose={renaming ? undefined : () => closeSidebarTab(api.id)}
		/>
	);
}

function SidebarNewTabButton() {
	const { t } = useTranslation("app");
	const shortcut = useShortcutLabel("newSidebarTab");
	return (
		<div className="flex h-full items-center px-0.5">
			<Button
				type="button"
				variant="ghost"
				size="icon-xs"
				className="rounded-md hover:bg-foreground/10 active:bg-foreground/15 dark:hover:bg-foreground/15 dark:active:bg-foreground/20"
				data-shortcut="newSidebarTab"
				aria-label={t("sidebarTabs.newTab")}
				title={
					shortcut
						? `${t("sidebarTabs.newTab")} (${shortcut})`
						: t("sidebarTabs.newTab")
				}
				onClick={() => newSidebarTab()}
			>
				<Plus className="size-4" aria-hidden />
			</Button>
		</div>
	);
}

function LauncherPinRow({
	icon: Icon,
	label,
	checked,
	onCheckedChange,
}: {
	icon: typeof MessageSquarePlus;
	label: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
}) {
	const id = useId();
	return (
		<div className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-foreground/[0.05]">
			<label
				htmlFor={id}
				className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5"
			>
				<Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
				<span className="truncate text-foreground text-xs">{label}</span>
			</label>
			<Switch
				id={id}
				size="sm"
				checked={checked}
				onCheckedChange={onCheckedChange}
			/>
		</div>
	);
}

function SidebarLauncher({
	api,
	params,
}: IDockviewPanelProps<SidebarPanelParams>) {
	const { t } = useTranslation("app");
	const [busy, setBusy] = useState(false);
	const [query, setQuery] = useState("");
	const [customizing, setCustomizing] = useState(false);
	const [active, setActive] = useState(api.isActive);
	useEffect(() => {
		const subscription = api.onDidActiveChange(({ isActive }) =>
			setActive(isActive),
		);
		setActive(api.isActive);
		return () => subscription.dispose();
	}, [api]);
	const pinnedIds = useStore(sidebarLauncherPinsStore, (s) => s.pinnedIds);
	const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
	const vaultPath = useVaultStore((store) => store.vaultPath);
	const tree = useVaultStore((store) => store.tree);
	const papers = useLibraryStore((store) => store.paperMetaByRelPath);
	const agentWindowOpen = useUiStore((store) => store.agentWindowOpen);
	const rightSidebarOpen = useUiStore((store) => store.rightSidebarOpen);
	const searchInput = useRef<HTMLInputElement>(null);
	const focusSearch = useRef(
		params.target.kind === "launcher" && params.target.focusSearch,
	);
	useEffect(() => {
		if (!rightSidebarOpen || !focusSearch.current) return;
		const frame = requestAnimationFrame(() => {
			if (!api.isActive || !searchInput.current) return;
			focusSearch.current = false;
			searchInput.current.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, [api, rightSidebarOpen]);
	const fallbackNotesPath = useWorkspaceStore(() => sidebarLauncherNotesPath());
	const notesPath =
		params.target.kind === "launcher" ? params.target.notesPath : undefined;
	const sourceNotesPath =
		notesPath === undefined && !agentWindowOpen ? fallbackNotesPath : notesPath;
	const files = useMemo(
		() => (vaultPath ? collectSidebarSearchFiles(tree, vaultPath, papers) : []),
		[tree, vaultPath, papers],
	);
	const search = query.trim();
	// Only the active new tab owns these keys. Results and the pin picker cover the cards.
	const shortcutsEnabled =
		rightSidebarOpen && active && !search && !customizing;
	const knownFile = files.some((file) => file.vaultRelPath === search);
	const webAddress = knownFile ? null : sidebarBrowserUrl(search);
	const fileSearch = webAddress ? "" : search;
	const [wikiResult, setWikiResult] = useState<{
		vault: string;
		query: string;
		hits: WikiSearchCandidate[];
	}>();
	useEffect(() => {
		if (!vaultPath || !fileSearch) {
			setWikiResult(undefined);
			return;
		}
		let cancelled = false;
		const timer = setTimeout(() => {
			void searchWikiLinks(vaultPath, fileSearch, { kind: "file" })
				.catch(() => [])
				.then((hits) => {
					if (!cancelled)
						setWikiResult({ vault: vaultPath, query: fileSearch, hits });
				});
		}, 150);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [vaultPath, fileSearch]);
	const wikiHits =
		wikiResult?.vault === vaultPath && wikiResult?.query === fileSearch
			? wikiResult.hits
			: undefined;
	const matches = useMemo(
		() =>
			vaultPath
				? rankSidebarSearchFiles(vaultPath, fileSearch, files, wikiHits ?? [])
				: [],
		[vaultPath, fileSearch, files, wikiHits],
	);
	const openBrowser = (url: string | null) => {
		if (url && !supportsSidebarBrowser()) openExternalUrl(url);
		else
			void openOrActivateSidebarTarget(
				{ kind: "browser", url },
				{ replace: api.id },
			);
	};
	const openFile = async (filePath: string, openNotes = false) => {
		const vault = getVaultPath();
		if (!vault) return;
		const generation = vaultLoadGeneration();
		const canOpen = () =>
			getVaultPath() === vault &&
			vaultLoadGeneration() === generation &&
			api.isVisible;
		setBusy(true);
		try {
			if (!canOpen()) return;
			const target = sidebarLauncherFileTarget(vault, filePath);
			if (!target) throw new Error(t("sidebarTabs.unsupportedFile"));
			const file = await readSidebarFile(vault, target, {
				allowMissingNotes: openNotes,
			});
			await openOrActivateSidebarTarget(target, {
				replace: api.id,
				canOpen,
				file,
			});
		} catch (error) {
			if (canOpen()) notifyError(errorText(error));
		} finally {
			setBusy(false);
		}
	};
	const cardClass =
		"apple-press apple-press-soft h-14 w-full min-w-0 animate-in fade-in-0 zoom-in-95 duration-(--motion-duration-fast) items-center justify-start gap-3 rounded-(--radius-card) px-3 text-start ring-1 ring-(--hairline-ring) ring-inset focus-visible:border-ring motion-reduce:animate-none motion-reduce:transition-none";
	const cardIconClass =
		"flex size-8 shrink-0 items-center justify-center rounded-(--radius-menu) bg-foreground/[0.06] text-foreground/85";
	const launcherItems: Array<{
		id: SidebarLauncherItemId;
		icon: typeof MessageSquarePlus;
		label: string;
		disabled: boolean;
		onClick: () => void;
	}> = [
		{
			id: "agent",
			icon: MessageSquarePlus,
			label: t("sidebarTabs.newAgent"),
			disabled: busy,
			onClick: () =>
				void openOrActivateSidebarTarget(
					{ kind: "agent", scopeId: `sidebar:${createViewId()}` },
					{ replace: api.id },
				),
		},
		{
			id: "notes",
			icon: NotebookPen,
			label: t("sidebarTabs.currentNotes"),
			disabled: busy || !sourceNotesPath,
			onClick: () => {
				if (sourceNotesPath) void openFile(sourceNotesPath, true);
			},
		},
		{
			id: "files",
			icon: FolderOpen,
			label: t("sidebarTabs.openFile"),
			disabled: busy,
			onClick: () =>
				void openOrActivateSidebarTarget(
					{ kind: "files" },
					{ replace: api.id },
				),
		},
		{
			id: "graph",
			icon: Share2,
			label: t("sidebarTabs.graph"),
			disabled: busy,
			onClick: () =>
				void openOrActivateSidebarTarget(
					{ kind: "graph" },
					{ replace: api.id },
				),
		},
		{
			id: "browser",
			icon: Globe,
			label: t("sidebarBrowser.title"),
			disabled: busy,
			onClick: () => openBrowser(null),
		},
		{
			id: "terminal",
			icon: SquareTerminal,
			label: t("sidebarTabs.terminal"),
			disabled: busy,
			onClick: () =>
				void openOrActivateSidebarTarget(
					{ kind: "terminal", cwd: getVaultPath() ?? null },
					{ replace: api.id },
				),
		},
	];
	const visibleLauncherItems = launcherItems.filter((item) =>
		pinnedSet.has(item.id),
	);
	return (
		<div
			data-sidebar-view={api.id}
			className="@container agentero-scroll flex h-full min-w-0 flex-col overflow-auto px-4 py-6 before:flex-[2_0_0px] after:flex-[3_0_0px] sm:px-6"
		>
			{/* Dockview lays the collapsed group out at its 100px minimum, then
			catches up a few frames after the rail opens; without the gate the
			launcher paints once as a 1-column card stack. Opacity keeps the
			search input focusable while the transient layout is hidden. */}
			<div className="mx-auto w-full max-w-[35rem] min-w-0 shrink-0 space-y-6 @max-[10rem]:opacity-0">
				<Command
					className="relative z-10 size-auto overflow-visible bg-transparent p-0"
					shouldFilter={false}
					label={t("sidebarTabs.searchFiles")}
				>
					<InputGroup className="h-10 rounded-full border-border/70 bg-muted/60 px-3 dark:bg-input/50">
						<InputGroupAddon className="pl-0 pr-1">
							<Search className="size-4" aria-hidden />
						</InputGroupAddon>
						<CommandPrimitive.Input
							ref={searchInput}
							data-slot="input-group-control"
							className="h-full min-w-0 flex-1 select-text bg-transparent text-sm outline-none placeholder:text-muted-foreground"
							value={query}
							onValueChange={setQuery}
							placeholder={t("sidebarTabs.searchFiles")}
						/>
					</InputGroup>
					<CommandList
						hidden={!search}
						aria-busy={Boolean(fileSearch && !wikiHits)}
						className="apple-glass-popover origin-top absolute inset-x-0 top-full mt-2 max-h-[min(13rem,32dvh)] rounded-xl border border-border/60 p-1 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:animate-none"
					>
						{webAddress ? (
							<CommandItem
								value={webAddress}
								onSelect={() => openBrowser(webAddress)}
							>
								<Globe className="text-muted-foreground" aria-hidden />
								<span className="min-w-0">
									<span className="block truncate">
										{t("sidebarBrowser.openAddress")}
									</span>
									<span className="block truncate text-muted-foreground text-xs">
										{webAddress}
									</span>
								</span>
							</CommandItem>
						) : matches.length ? (
							matches.map(({ vaultRelPath: path, label }) => {
								const Icon = contextPathIcon(path);
								return (
									<CommandItem
										key={path}
										value={path}
										disabled={busy}
										onSelect={() => void openFile(path)}
										title={path}
									>
										<Icon
											className="size-4 text-muted-foreground"
											aria-hidden
										/>
										<span className="min-w-0">
											<span className="block truncate">{label}</span>
											{path !== label && (
												<span className="block truncate text-muted-foreground text-xs">
													{path}
												</span>
											)}
										</span>
									</CommandItem>
								);
							})
						) : (
							<p className="px-3 py-2 text-muted-foreground text-xs">
								{t(
									wikiHits
										? "sidebarTabs.noMatchingFiles"
										: "commandPalette.searching",
								)}
							</p>
						)}
					</CommandList>
				</Command>
				<div className="space-y-2.5">
					<div className="flex items-center justify-between gap-2">
						<h2 className="font-semibold text-muted-foreground text-xs">
							{t("sidebarTabs.open")}
						</h2>
						<Popover onOpenChange={setCustomizing}>
							<Tooltip>
								<TooltipTrigger asChild>
									<PopoverTrigger asChild>
										<QuietIconButton
											className="apple-press"
											aria-label={t("sidebarTabs.customizeLauncher")}
										>
											<SlidersHorizontal className="size-3.5" aria-hidden />
										</QuietIconButton>
									</PopoverTrigger>
								</TooltipTrigger>
								<TooltipContent side="left" sideOffset={6}>
									{t("sidebarTabs.customizeLauncher")}
								</TooltipContent>
							</Tooltip>
							<PopoverContent
								align="end"
								sideOffset={6}
								className="apple-glass-popover w-60 gap-1 rounded-(--radius-menu) border-0 p-1.5 text-xs"
							>
								<p className="px-2 py-1 font-medium text-caption text-muted-foreground">
									{t("sidebarTabs.customizeLauncher")}
								</p>
								<div className="flex flex-col gap-0.5">
									{launcherItems.map((item) => (
										<LauncherPinRow
											key={item.id}
											icon={item.icon}
											label={item.label}
											checked={pinnedSet.has(item.id)}
											onCheckedChange={(checked) =>
												setLauncherItemPinned(item.id, checked)
											}
										/>
									))}
								</div>
							</PopoverContent>
						</Popover>
					</div>
					{/* Two fixed tracks only once the longest label fits; four equal
					columns crammed every label against its padding edge, and auto-fit
					orphaned the last card on narrower rails. Below the breakpoint the
					actions stack so each label gets the full pane width. */}
					{visibleLauncherItems.length > 0 ? (
						<div className="grid grid-cols-1 gap-2 @min-[31rem]:grid-cols-2">
							{visibleLauncherItems.map((item) => {
								const Icon = item.icon;
								return (
									<Button
										key={item.id}
										type="button"
										variant="secondary"
										className={cardClass}
										data-shortcut={
											shortcutsEnabled
												? LAUNCHER_SHORTCUTS[item.id].id
												: undefined
										}
										data-shortcut-side="inline"
										disabled={item.disabled}
										onClick={item.onClick}
									>
										<span className={cardIconClass}>
											<Icon className="size-4" aria-hidden />
										</span>
										<span className="min-w-0 truncate">{item.label}</span>
									</Button>
								);
							})}
						</div>
					) : (
						<p className="rounded-xl border border-border/70 border-dashed px-4 py-5 text-center text-muted-foreground text-xs">
							{t("sidebarTabs.launcherEmpty")}
						</p>
					)}
				</div>
			</div>
		</div>
	);
}

const components = {
	agent: SidebarAgent,
	launcher: SidebarLauncher,
	files: SidebarFiles,
	graph: SidebarGraph,
	pdf: SidebarFile,
	notes: SidebarFile,
	html: SidebarFile,
	image: SidebarFile,
	text: SidebarFile,
	browser: SidebarBrowser,
	terminal: SidebarTerminal,
	swarm: SidebarSwarm,
};

function SidebarDock({ vaultPath }: { vaultPath: string }) {
	useEffect(startSidebarPdfSurface, []);
	const { t } = useTranslation(["app", "viewer", "agent"]);
	const root = useRef<HTMLElement>(null);
	const disconnect = useRef<(() => void) | null>(null);
	const paperFolders = useVaultStore((store) => store.paperFolders);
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
	const handleDrop = useCallback((event: DockviewDidDropEvent) => {
		const data = event.getData();
		if (!data?.panelId || !isCrossDockTransfer(data, "sidebar")) return;
		void moveMainPanelToSidebar(data.panelId);
	}, []);
	const getTabContextMenuItems = useCallback(
		(params: GetTabContextMenuItemsParams) =>
			sidebarTabContextMenuItems(params, {
				vaultPath,
				paperFolders,
				labels: {
					copyPath: t("tabs.contextCopyPath"),
					copiedPath: t("tabs.copiedPath"),
					copyPathFailed: t("tabs.copyPathFailed"),
					openNotes: t("tabs.contextOpenNotes"),
					exportAnnotatedPdf: t("viewer:pdf.exportAnnotatedPdf"),
					moveToMain: t("tabs.contextMoveToMain"),
					moveToNewWindow: t("tabs.contextMoveToNewWindow"),
					close: t("tabs.contextClose"),
					closeOthers: t("tabs.contextCloseOthers"),
					closeAll: t("tabs.contextCloseAll"),
					createTabGroup: t("tabs.contextCreateTabGroup"),
					removeFromTabGroup: t("tabs.contextRemoveFromTabGroup"),
					defaultGroupName: t("tabs.tabGroupDefaultName"),
				},
			}),
		[paperFolders, t, vaultPath],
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
	const onReady = useCallback(
		({ api }: DockviewReadyEvent) => {
			disconnect.current?.();
			let agents: ReturnType<typeof listAgents> | undefined;
			const dragGuard =
				root.current && installDockviewDragSelectionGuard(root.current, api);
			const unregisterTransfer = registerDockTransfer("sidebar", api.id);
			// Dockview only consults the group's unhandled-drag hook for drags
			// started by another container. Accept those so the drop overlay
			// appears and `onDidDrop` is dispatched.
			const acceptCrossDock = api.onUnhandledDragOver((event) => {
				const transfer = event.getData();
				if (
					isCrossDockTransfer(transfer, "sidebar") &&
					transfer?.panelId &&
					canMoveMainPanelToSidebar(transfer.panelId)
				) {
					event.accept();
				}
			});
			const disconnectDock = connectSidebarDock(api, vaultPath, {
				title: (target) =>
					target.kind === "agent"
						? target.sessionRef?.title || t("labels.agent")
						: target.kind === "launcher"
							? t("sidebarTabs.newTab")
							: target.kind === "browser"
								? target.url
									? new URL(target.url).hostname
									: t("sidebarBrowser.title")
								: target.kind === "files"
									? t("sidebarTabs.filesTab")
									: target.kind === "graph"
										? t("sidebarTabs.graph")
										: target.kind === "terminal"
											? t("sidebarTabs.terminal")
											: target.kind === "swarm"
												? swarmStore.getState().swarms[target.swarmId]?.title ||
													t("agent:swarm.title")
												: target.kind === "pdf" && target.pane === "translation"
													? t("viewer:pdf.translation.tabTitle", {
															title: basenameOf(target.vaultRelPath),
														})
													: basenameOf(target.vaultRelPath),
				restoreTarget: async (target) => {
					if (
						target.kind === "browser" ||
						target.kind === "files" ||
						target.kind === "graph" ||
						target.kind === "terminal" ||
						target.kind === "swarm"
					)
						return target;
					if (target.kind !== "agent")
						return restoreSidebarFile(vaultPath, target);
					const ref = target.sessionRef;
					if (!ref) return target;
					if (isDismissedAcpSession(ref.agentId, ref.providerSessionId))
						return null;
					agents ??= listAgents();
					const list = await agents.catch(() => null);
					return list && !list.agents.some((agent) => agent.id === ref.agentId)
						? null
						: target;
				},
			});
			disconnect.current = () => {
				acceptCrossDock.dispose();
				unregisterTransfer();
				dragGuard?.dispose();
				disconnectDock();
			};
		},
		[t, vaultPath],
	);
	useEffect(() => () => disconnect.current?.(), []);

	return (
		<aside
			ref={root}
			data-right-sidebar
			tabIndex={-1}
			className="agentero-dockview agentero-dock-global h-full min-h-0 min-w-0 bg-sidebar"
			aria-label={t("titlebar.showRightSidebar")}
		>
			<DockviewReact
				className="h-full w-full"
				theme={agenteroDockTheme}
				components={components}
				defaultTabComponent={SidebarTab}
				leftHeaderActionsComponent={SidebarNewTabButton}
				noPanelsOverlay="emptyGroup"
				disableFloatingGroups
				dndStrategy="pointer"
				dndEdges={false}
				onReady={onReady}
				onDidDrop={handleDrop}
				getTabContextMenuItems={getTabContextMenuItems}
				getTabGroupChipContextMenuItems={getTabGroupChipContextMenuItems}
				tabGroupAccent="palette"
				tabGroupColors={tabGroupColors}
				tabGroupChipComponent={AgenteroTabGroupChip}
			/>
		</aside>
	);
}

export function RightSidebar() {
	const vaultPath = useVaultStore((store) => store.vaultPath);
	return vaultPath ? (
		<SidebarDock key={vaultPath} vaultPath={vaultPath} />
	) : null;
}
