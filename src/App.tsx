/**
 * App shell: thin composition layer. Domain state lives in zustand vanilla
 * stores (`src/lib/<domain>/store.ts`) and behavior in plain action modules;
 * heavy surfaces (file tree, dockview workspace, right rail, dialogs)
 * subscribe to their own slices so the shell re-renders only on layout-level
 * changes (vault switch, rail collapse, PDF immersive mode).
 */

import { FolderOpen } from "lucide-react";
import {
	Fragment,
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import {
	isCommittedRefreshPath,
	noteExternalLibraryPaths,
	noteTreePaths,
} from "@/app/bootstrap/refresh-wave";
import {
	onboardingStore,
	requestOnboarding,
} from "@/components/onboarding/onboarding-store";
import { AppDialogs } from "@/components/shell/app-dialogs";
import { BackgroundTasksPanel } from "@/components/shell/background-tasks-panel";
import { ErrorBoundary } from "@/components/shell/error-boundary";
import { fileTreeHandle } from "@/components/shell/file-tree-registry";
import { RightSidebar } from "@/components/shell/right-sidebar";
import { ShortcutPeekProvider } from "@/components/shell/shortcut-peek-provider";
import { TitleBar } from "@/components/shell/title-bar";
import { VaultSidebar } from "@/components/shell/vault-sidebar";
import { VaultWelcome } from "@/components/shell/vault-welcome";
import { WikiNavProvider } from "@/components/shell/wiki-nav-provider";
import {
	ResizableGroup,
	ResizableHandle,
	ResizablePanel,
} from "@/components/ui/resizable";
import { WorkspaceHost } from "@/components/workspace/workspace-host";
import { useAgentCatalogPrefetch } from "@/hooks/use-agent-catalog-prefetch";
import { useAppBootstrap } from "@/hooks/use-app-bootstrap";
import { useAppShortcuts } from "@/hooks/use-app-shortcuts";
import {
	useSettings,
	useUiStore,
	useVaultStore,
	useWritingStore,
} from "@/hooks/use-app-stores";
import { useConfigReminders } from "@/hooks/use-config-reminders";
import { useConnectorSync } from "@/hooks/use-connector-sync";
import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import { useFeatureTour } from "@/hooks/use-feature-tour";
import { useLayoutModelPrefetch } from "@/hooks/use-layout-model-prefetch";
import { useMcpSync } from "@/hooks/use-mcp-sync";
import { useNativeMenuEvents } from "@/hooks/use-native-menu-events";
import { useAnyModalOverlayOpen } from "@/hooks/use-overlay-registration";
import { usePaperBackfillPrompt } from "@/hooks/use-paper-backfill-prompt";
import { useSaveOnWindowClose } from "@/hooks/use-save-on-window-close";
import {
	RIGHT_SIDEBAR_MAX_RATIO,
	RIGHT_SIDEBAR_MIN_PX,
	SIDEBAR_MAX_RATIO,
	SIDEBAR_MIN_PX,
	useShellLayout,
} from "@/hooks/use-shell-layout";
import { useVaultFileEvents } from "@/hooks/use-vault-file-events";
import { agentDock } from "@/lib/agent/agent-dock-registry";
import { runSelectionQuickChat } from "@/lib/agent/selection-quick-chat";
import { cn } from "@/lib/core/utils";
import { RAIL_RECORD_MIN_PX } from "@/lib/layout";
import { listenOnboardingRequest } from "@/lib/onboarding/api";
import { openMagicWand } from "@/lib/paper/import-actions";
import {
	observePaperResources,
	paperResourceChanged,
} from "@/lib/paper/resources";
import { perfActive } from "@/lib/platform/perf";
import { isMacOS, isMobileApp, isTauri } from "@/lib/platform/tauri";
import { UI_SCALE_PRESETS } from "@/lib/settings";
import { getSettings, patchSettings } from "@/lib/settings/store";
import { closeTopOverlay } from "@/lib/shell/overlay-stack";
import {
	openSettingsWindow,
	toggleSettingsWindow,
} from "@/lib/shell/settings-window";
import {
	type LayoutMode,
	layout,
	openPalette,
	toggleSidebar,
	uiStore,
} from "@/lib/shell/ui-store";
import { toggleBorderlessFullscreen } from "@/lib/shell/window-fullscreen";
import { renameMayAffectWikiTargets } from "@/lib/wiki";
import {
	scheduleWikiRebuild,
	shouldIgnoreInternalRenameEvent,
} from "@/lib/wiki/store";
import {
	applyDiskChange,
	closeTabOrWindow,
	cycleActiveGroupTab,
	cycleActiveTab,
	reopenClosedTab,
	splitActivePane,
	splitActivePaneDown,
} from "@/lib/workspace/actions";
import { handleExternalRename } from "@/lib/workspace/actions/wiki-rename";
import {
	closeAgentTabOrWindow,
	splitAgentModePane,
	toggleAgentWindow,
} from "@/lib/workspace/agent/agent-window";
import { focusAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { runChatShortcut } from "@/lib/workspace/agent/selection-chat-shortcut";
import { toggleActiveMarkdownSource } from "@/lib/workspace/markdown-source-toggle";
import {
	closeFocusedSidebarTab,
	cycleFocusedSidebarTab,
	newSidebarTab,
	trackSidebarTabInteraction,
} from "@/lib/workspace/sidebar-tab-actions";
import { toggleChat } from "@/lib/workspace/ui-window-actions";
import {
	createNewVault,
	deleteSelectedPath,
	migrateZoteroFromWelcome,
	newWindow,
	openLocalVaultPath,
	openRecentVault,
	openRemoteVault,
	openSelectedInTerminal,
	openVault,
	refreshAll,
	removeRecent,
	revealSelectedInFinder,
} from "@/lib/workspace/vault-actions";
import { resolveActivePdfHandle } from "@/lib/workspace/viewer/pdf-viewer-registry";

const AgentWorkspace = lazy(() =>
	import("@/components/agent/zen/agent-workspace").then((m) => ({
		default: m.AgentWorkspace,
	})),
);
const AgentHistorySidebar = lazy(() =>
	import("@/components/agent/zen/agent-history-sidebar").then((m) => ({
		default: m.AgentHistorySidebar,
	})),
);
const OnboardingRoot = lazy(() =>
	import("@/components/onboarding/onboarding-root").then((m) => ({
		default: m.OnboardingRoot,
	})),
);
const WritingDialogs = lazy(() =>
	import("@/components/writing/writing-dialogs").then((m) => ({
		default: m.WritingDialogs,
	})),
);

function WritingDialogsGate() {
	const active = useWritingStore((s) => s.historyActive || s.syncActive);
	const [mounted, setMounted] = useState(active);
	useEffect(() => {
		if (active) setMounted(true);
	}, [active]);
	if (!mounted) return null;
	return (
		<Suspense fallback={null}>
			<WritingDialogs />
		</Suspense>
	);
}

function OnboardingGate() {
	const onboardingDone = useSettings((s) => s.onboardingDone);
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const recentCount = useVaultStore((s) => s.recentVaults.length);
	const storeActive = useStore(
		onboardingStore,
		(s) => s.open || s.vaultSetupPending,
	);
	const shouldAutoShow =
		isTauri() &&
		!isMobileApp() &&
		!perfActive() &&
		!onboardingDone &&
		!vaultPath &&
		recentCount === 0;
	const [mounted, setMounted] = useState(shouldAutoShow || storeActive);

	useEffect(() => {
		if (shouldAutoShow || storeActive) setMounted(true);
	}, [shouldAutoShow, storeActive]);

	useEffect(() => {
		let cancelled = false;
		let unlisten: (() => void) | undefined;
		void listenOnboardingRequest(() => {
			if (!cancelled) {
				requestOnboarding();
				setMounted(true);
			}
		}).then((off) => {
			if (cancelled) off();
			else unlisten = off;
		});
		return () => {
			cancelled = true;
			unlisten?.();
		};
	}, []);

	if (!mounted) return null;
	return (
		<Suspense fallback={null}>
			<OnboardingRoot />
		</Suspense>
	);
}

// macOS keeps native traffic lights (Overlay title bar) and a native menu bar.
// Other desktop platforms also use native decorations, but have no native menu
// bar, so the title bar shows a Settings gear as the entry point.
const isMacDesktop = isTauri() && isMacOS();
const showSettingsGear = isTauri() && !isMacOS();

function zoomIn(): void {
	const current = getSettings().uiScale;
	const idx = UI_SCALE_PRESETS.findIndex((s) => s > current);
	const next = idx === -1 ? current : UI_SCALE_PRESETS[idx];
	if (next !== current) patchSettings({ uiScale: next });
}

function zoomOut(): void {
	const current = getSettings().uiScale;
	let next = current;
	for (let i = UI_SCALE_PRESETS.length - 1; i >= 0; i--) {
		if (UI_SCALE_PRESETS[i] < current) {
			next = UI_SCALE_PRESETS[i];
			break;
		}
	}
	if (next !== current) patchSettings({ uiScale: next });
}

function zoomReset(): void {
	if (getSettings().uiScale !== 1) patchSettings({ uiScale: 1 });
}

function toggleImmersiveReading(): void {
	if (!uiStore.getState().immersiveReading && !resolveActivePdfHandle()) return;
	layout()?.toggleImmersiveReading();
}

function closeFocusedTab(browserFocused = false): void {
	if (closeTopOverlay() || closeFocusedSidebarTab(browserFocused)) return;
	if (uiStore.getState().agentWindowOpen) closeAgentTabOrWindow();
	else closeTabOrWindow();
}

function cycleFocusedTab(delta: -1 | 1, browserFocused = false): void {
	if (cycleFocusedSidebarTab(delta, browserFocused)) return;
	if (uiStore.getState().agentWindowOpen) agentDock()?.cycleActive(delta);
	else cycleActiveTab(delta);
}

/**
 * ⌘D / ⇧⌘D: Agent mode owns the center, so a split there starts a new
 * conversation in the new pane; outside it the document dock splits as usual.
 */
function splitFocusedPane(direction: "right" | "below"): void {
	if (splitAgentModePane(direction)) return;
	if (direction === "right") splitActivePane();
	else splitActivePaneDown();
}

/** Title bar wrapper: subscribes to tabs/ui itself so the shell stays still. */
function AppTitleBar() {
	const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
	const rightSidebarOpen = useUiStore((s) => s.rightSidebarOpen);
	const layoutMode = useUiStore((s) => s.layoutMode);
	const agentWindowOpen = useUiStore((s) => s.agentWindowOpen);
	const vaultPath = useVaultStore((s) => s.vaultPath);
	// PERF: stable identity — an inline arrow would break TitleBar's memo.
	const applyLayoutMode = useCallback(
		(mode: Exclude<LayoutMode, "custom">) => layout()?.applyLayoutMode(mode),
		[],
	);

	return (
		<TitleBar
			isMacDesktop={isMacDesktop}
			showSettingsGear={showSettingsGear}
			agentWindowOpen={agentWindowOpen}
			agentWindowAvailable={Boolean(vaultPath)}
			sidebarCollapsed={sidebarCollapsed}
			rightSidebarOpen={rightSidebarOpen}
			layoutMode={layoutMode}
			onToggleSidebar={toggleSidebar}
			onToggleAgent={toggleChat}
			onToggleAgentWindow={toggleAgentWindow}
			onApplyLayoutMode={applyLayoutMode}
			onToggleImmersive={toggleImmersiveReading}
			onOpenSettings={openSettingsWindow}
		/>
	);
}

/** Welcome / no-vault center pane (desktop picker or web hint). */
function WelcomeCenter() {
	const { t } = useTranslation(["app"]);
	const busy = useVaultStore((s) => s.busy);
	const recentVaults = useVaultStore((s) => s.recentVaults);
	if (!isTauri()) {
		return (
			<div className="agentero-scroll flex min-h-0 flex-1 select-none flex-col items-center justify-center gap-4 bg-muted/30 p-6 text-center">
				<FolderOpen className="size-10 text-muted-foreground" />
				<div className="max-w-xs space-y-2">
					<p className="font-medium text-sm">{t("vault.noVaultOpenTitle")}</p>
					<p className="text-muted-foreground text-xs">
						{t("vault.runTauriPrefix")}{" "}
						<code className="select-text rounded bg-muted px-1 py-0.5">
							pnpm tauri dev
						</code>
						{t("vault.runTauriSuffix")}
					</p>
				</div>
			</div>
		);
	}
	return (
		<VaultWelcome
			recentVaults={recentVaults}
			busy={busy}
			onOpenVault={() => void openVault()}
			onOpenRemoteVault={(args) => void openRemoteVault(args)}
			onCreateVault={() => void createNewVault()}
			onMigrateZotero={() => void migrateZoteroFromWelcome()}
			onOpenRecent={(path) => void openRecentVault(path)}
			onRemoveRecent={removeRecent}
			onOpenRestoredVault={(path) => void openLocalVaultPath(path)}
		/>
	);
}

export default function App() {
	useTranslation(["app"]);
	useAppBootstrap();
	useConnectorSync();
	useMcpSync();
	useLayoutModelPrefetch();
	// Soft-probe catalog ACP agents at open (sidebar panel is lazy-mounted).
	useAgentCatalogPrefetch();
	// Cancel WebView navigation and route unclaimed external PDF drops globally.
	useExternalFileDrop();
	// First-vault highlight tour (driver.js) + Settings replay listener.
	useFeatureTour();
	// Low-frequency config reminders (#658): startup layout-model hint.
	useConfigReminders();
	// Vault backfill prompt: lib decides when, this window renders the toast.
	usePaperBackfillPrompt();
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const {
		groupElementRef,
		sidebarPanelRef,
		rightSidebarPanelRef,
		sourcePanelRef,
		sidebarAsideRef,
		editorPaneRef,
		leftWidthPxRef,
		rightWidthPxRef,
		initialLeftPx,
		initialRightPx,
		isRailTransitioning,
		stopRailTransition,
		beginRailDrag,
		handleUserLayoutChanged,
		resetRailWidth,
	} = useShellLayout(vaultPath);

	const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
	const rightSidebarOpen = useUiStore((s) => s.rightSidebarOpen);
	const immersiveReading = useUiStore((s) => s.immersiveReading);
	const agentWindowOpen = useUiStore((s) => s.agentWindowOpen);
	const initialSidebarSize = useRef(sidebarCollapsed ? 0 : initialLeftPx);
	const initialRightSidebarSize = useRef(rightSidebarOpen ? initialRightPx : 0);
	const [agentWindowMounted, setAgentWindowMounted] = useState(false);

	useEffect(() => {
		if (agentWindowOpen) setAgentWindowMounted(true);
	}, [agentWindowOpen]);

	useEffect(() => observePaperResources(vaultPath), [vaultPath]);

	// Host Vault filesystem watcher → editor reseed, tree refresh, wiki rebuild.
	useVaultFileEvents({
		vaultPath,
		onDiskChange: (absPath) => {
			paperResourceChanged(absPath);
			void applyDiskChange(absPath);
		},
		onStructuralChange: (paths) => {
			noteTreePaths(paths.filter((path) => !isCommittedRefreshPath(path)));
		},
		onLibraryChange: noteExternalLibraryPaths,
		onWikiChange: scheduleWikiRebuild,
		shouldIgnoreEvent: shouldIgnoreInternalRenameEvent,
		onExternalRename: (rename, payload) => {
			if (renameMayAffectWikiTargets(payload.paths)) {
				return handleExternalRename(rename);
			}
		},
		onUnverifiedRename: (payload) => {
			// Incomplete OS rename pairs cannot authorize link rewrites. Path-extension
			// heuristics still run (md/pdf/images/dirs), but toasting every echo was
			// noisy for ordinary saves — log only.
			if (renameMayAffectWikiTargets(payload.paths)) {
				console.warn(
					"[wiki] unverified external rename; links left unchanged",
					payload.paths,
				);
			}
		},
	});

	const anyModalOverlayOpen = useAnyModalOverlayOpen();
	useEffect(trackSidebarTabInteraction, []);
	useSaveOnWindowClose();
	useAppShortcuts(anyModalOverlayOpen, {
		settings: toggleSettingsWindow,
		// Esc → dismiss top overlay (settings, palette, dialogs…)
		closeSheet: () => {
			closeTopOverlay();
		},
		newWindow: () => void newWindow(),
		openVault: () => void openVault(),
		createVault: () => void createNewVault(),
		refreshTree: refreshAll,
		revealInFinder: () => {
			revealSelectedInFinder();
		},
		openInTerminal: () => {
			openSelectedInTerminal();
		},
		deleteTreeItem: () => {
			// One owner for ⌘⌫: batch the tree selection when there is one,
			// otherwise delete the open row. The tree no longer runs its own
			// Backspace handler, so the same gesture cannot delete twice.
			const handle = fileTreeHandle();
			if (handle?.hasSelection()) handle.deleteSelected();
			else deleteSelectedPath();
		},
		collapseTreeCurrent: () => {
			fileTreeHandle()?.collapseSelected();
		},
		collapseTreeDefault: () => {
			fileTreeHandle()?.collapseToDefault();
		},
		copyTreeItem: () => {
			fileTreeHandle()?.copySelected();
		},
		cutTreeItem: () => {
			fileTreeHandle()?.cutSelected();
		},
		pasteTreeItem: () => {
			fileTreeHandle()?.pasteIntoSelected();
		},
		magicWand: openMagicWand,
		// The quick open lives in the title bar; immersive reading hides that
		// chrome, so there is nowhere to show it.
		quickOpen: () => {
			if (!uiStore.getState().immersiveReading) openPalette("go");
		},
		commandPalette: () => {
			if (!uiStore.getState().immersiveReading) openPalette("commands");
		},
		toggleMarkdownSource: () => toggleActiveMarkdownSource(),
		toggleSidebar,
		toggleChat: runChatShortcut,
		// ⌘K: in-page Quick chat (Ask) from the armed PDF / Plaza selection.
		quickChat: () => {
			runSelectionQuickChat();
		},
		// Pin a staged selection, surface the owning chat, and focus its composer.
		addSelectionToChat: () => runChatShortcut(true),
		focusSidebar: () => layout()?.focusSidebar(),
		focusEditor: () => {
			if (uiStore.getState().agentWindowOpen) {
				focusAgentComposer();
				return;
			}
			layout()?.focusEditorPane();
		},
		focusNotes: () => layout()?.focusNotesEditor(),
		newSidebarTab,
		closeTab: closeFocusedTab,
		reopenTab: reopenClosedTab,
		splitPane: () => splitFocusedPane("right"),
		splitPaneDown: () => splitFocusedPane("below"),
		nextTab: () => cycleFocusedTab(1),
		prevTab: () => cycleFocusedTab(-1),
		nextGroupTab: () => {
			if (uiStore.getState().agentWindowOpen) agentDock()?.cycleGroupTab(1);
			else cycleActiveGroupTab(1);
		},
		prevGroupTab: () => {
			if (uiStore.getState().agentWindowOpen) agentDock()?.cycleGroupTab(-1);
			else cycleActiveGroupTab(-1);
		},
		zoomIn,
		zoomOut,
		zoomReset,
		// ⌘. — toggle layout element selection for the paper being read.
		// Handles live on the PDF body tab; when NOTES is focused (default
		// split), resolve the sibling paper tab instead of requiring mode=pdf.
		layoutElementSelection: () => {
			resolveActivePdfHandle()?.toggleElementSelection();
		},
		// ⌥A — toggle the reading view between 原文 and 译文 for the paper.
		// 对照 is entered from the toolbar view switch.
		layoutTranslate: () => {
			resolveActivePdfHandle()?.toggleLayoutTranslate();
		},
		// F11 — Windows borderless fullscreen. Chrome stays. If immersive
		// reading is up, leave that instead of stacking a second fullscreen.
		toggleFullscreen: () => {
			if (uiStore.getState().immersiveReading) {
				toggleImmersiveReading();
				return;
			}
			void toggleBorderlessFullscreen();
		},
		immersiveReading: toggleImmersiveReading,
	});

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.repeat || event.isComposing) return;
			if (!uiStore.getState().immersiveReading) return;
			if (event.defaultPrevented) return;
			const target = event.target;
			if (
				target instanceof Element &&
				target.closest("textarea, [contenteditable='true'], [role='dialog']")
			) {
				return;
			}
			event.preventDefault();
			toggleImmersiveReading();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	useNativeMenuEvents({
		onSettings: openSettingsWindow,
		onOpenVault: () => void openVault(),
		onCreateVault: () => void createNewVault(),
		onRefresh: refreshAll,
		onToggleSidebar: toggleSidebar,
		onSplitPane: () => splitFocusedPane("right"),
		onSplitPaneDown: () => splitFocusedPane("below"),
		onToggleChat: runChatShortcut,
		onNewSidebarTab: () => {
			if (!anyModalOverlayOpen) newSidebarTab();
		},
		onCycleTab: (delta, browserFocused) => {
			if (!anyModalOverlayOpen) cycleFocusedTab(delta, browserFocused);
		},
		onCloseTabOrWindow: closeFocusedTab,
	});

	return (
		<>
			<ShortcutPeekProvider />
			<WikiNavProvider>
				<div className="flex h-dvh max-h-dvh flex-col overflow-hidden bg-background text-foreground">
					{/*
				  macOS title bar (traffic lights row): Tauri Overlay + hiddenTitle.
				  Height must match trafficLightPosition math in tao (≈32px → h-8).
				*/}
					{!immersiveReading && <AppTitleBar />}

					<ErrorBoundary label="workspace">
						<ResizableGroup
							elementRef={groupElementRef}
							orientation="horizontal"
							className="h-full min-h-0 flex-1 overflow-hidden motion-safe:data-[animating-rail]:[&>[data-panel]]:transition-[flex-grow] motion-safe:data-[animating-rail]:[&>[data-panel]]:duration-(--motion-duration-normal) motion-safe:data-[animating-rail]:[&>[data-panel]]:ease-(--motion-ease-out)"
							onLayoutChanged={(nextLayout, meta) => {
								if (!meta.isUserInteraction) return;
								handleUserLayoutChanged(nextLayout, Boolean(vaultPath));
							}}
						>
							{vaultPath ? (
								<Fragment>
									<ResizablePanel
										id="sidebar"
										panelRef={sidebarPanelRef}
										defaultSize={initialSidebarSize.current}
										minSize={SIDEBAR_MIN_PX}
										maxSize={`${Math.round(SIDEBAR_MAX_RATIO * 100)}%`}
										collapsible
										collapsedSize={0}
										// Keep pixel width when the right rail or Notes column toggles.
										groupResizeBehavior="preserve-pixel-size"
										className="min-h-0 overflow-hidden"
										onResize={(size) => {
											if (isRailTransitioning()) return;
											if (size.inPixels >= RAIL_RECORD_MIN_PX) {
												leftWidthPxRef.current = size.inPixels;
											}
										}}
									>
										{/*
									  `isolate` (stacking context) separates the rail from the PDF
									  pane, but a whole-rail `transform-gpu` GPU layer goes
									  unpainted in WKWebView after paper open / tab switch /
									  import and only recovers on scroll. Rows use `top`, not
									  `translateY`, so no compositing layer is needed here.
									*/}
										<aside
											ref={sidebarAsideRef}
											data-vault-sidebar={agentWindowOpen ? undefined : ""}
											className="flex h-full min-h-0 flex-col overflow-hidden bg-sidebar isolate"
										>
											<div
												className={cn(
													"h-full min-h-0",
													agentWindowOpen ? "hidden" : "flex flex-col",
												)}
											>
												<VaultSidebar />
											</div>
											{agentWindowMounted ? (
												<div
													className={cn(
														"h-full min-h-0",
														!agentWindowOpen && "hidden",
													)}
												>
													<Suspense fallback={null}>
														<AgentHistorySidebar active={agentWindowOpen} />
													</Suspense>
												</div>
											) : null}
										</aside>
									</ResizablePanel>

									{/*
									  Keep the Separator mounted while the rail is collapsed.
									  Unmounting it as part of the collapse leaves
									  react-resizable-panels with a stale layout: expand() /
									  resize() then fail silently and the separator cannot be
									  dragged again (#1163). Hide it with layout-neutral classes
									  instead.
									*/}
									<ResizableHandle
										disableDoubleClick
										className={cn(
											sidebarCollapsed && "pointer-events-none opacity-0",
											sidebarCollapsed && !agentWindowOpen && "w-0",
										)}
										disabled={sidebarCollapsed}
										onDoubleClick={() => resetRailWidth("left")}
										onPointerDown={beginRailDrag}
										onKeyDown={stopRailTransition}
									/>
								</Fragment>
							) : null}

							<ResizablePanel
								id="source"
								panelRef={sourcePanelRef}
								minSize={200}
								collapsible
								collapsedSize={0}
								className="min-h-0 min-w-0 overflow-hidden"
							>
								<div
									ref={editorPaneRef}
									className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
								>
									{/* Document panels + library toolbar live inside dockview. */}
									{!vaultPath ? (
										<WelcomeCenter />
									) : (
										<div className="relative h-full min-h-0 flex-1 overflow-hidden">
											<div
												className={cn(
													"h-full min-h-0",
													agentWindowOpen && "hidden",
												)}
											>
												<WorkspaceHost />
												<WritingDialogsGate />
												<div
													id="bottom-agent-host"
													className="pointer-events-none absolute inset-x-3 bottom-3 z-30 flex max-h-[calc(100%-1.5rem)] justify-center"
												/>
											</div>
											{agentWindowMounted ? (
												<div
													className={cn(
														"absolute inset-0 min-h-0",
														!agentWindowOpen && "hidden",
													)}
												>
													<Suspense fallback={null}>
														<AgentWorkspace />
													</Suspense>
												</div>
											) : null}
										</div>
									)}
								</div>
							</ResizablePanel>

							{/* Right sidebar: always mounted + collapsible (same as left).
							    Its Separator stays mounted too (see the left rail above). */}
							<ResizableHandle
								disableDoubleClick
								className={cn(
									!rightSidebarOpen && "pointer-events-none w-0 opacity-0",
								)}
								disabled={!rightSidebarOpen}
								onDoubleClick={() => resetRailWidth("right")}
								onPointerDown={beginRailDrag}
								onKeyDown={stopRailTransition}
							/>
							<ResizablePanel
								id="right-sidebar"
								panelRef={rightSidebarPanelRef}
								defaultSize={initialRightSidebarSize.current}
								minSize={RIGHT_SIDEBAR_MIN_PX}
								maxSize={`${Math.round(RIGHT_SIDEBAR_MAX_RATIO * 100)}%`}
								collapsible
								collapsedSize={0}
								groupResizeBehavior="preserve-pixel-size"
								className="min-h-0 overflow-hidden"
								onResize={(size) => {
									if (isRailTransitioning()) return;
									if (size.inPixels >= RAIL_RECORD_MIN_PX) {
										rightWidthPxRef.current = size.inPixels;
									}
								}}
							>
								<RightSidebar />
							</ResizablePanel>
						</ResizableGroup>
					</ErrorBoundary>

					<AppDialogs />

					{!immersiveReading && <BackgroundTasksPanel />}

					{/* First-run setup wizard (Raycast-style full-window overlay). */}
					<OnboardingGate />
				</div>
			</WikiNavProvider>
		</>
	);
}
