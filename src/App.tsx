/**
 * App shell: thin composition layer. Domain state lives in zustand vanilla
 * stores (`src/lib/<domain>/store.ts`) and behavior in plain action modules;
 * heavy surfaces (file tree, dockview workspace, right rail, dialogs)
 * subscribe to their own slices so the shell re-renders only on layout-level
 * changes (vault switch, rail collapse, PDF immersive mode).
 */

import { FolderOpen } from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentHistorySidebar } from "@/components/agent/zen/agent-history-sidebar";
import { AgentWorkspace } from "@/components/agent/zen/agent-workspace";
import { OnboardingRoot } from "@/components/onboarding/onboarding-root";
import { AppDialogs } from "@/components/shell/app-dialogs";
import { BackgroundTasksPanel } from "@/components/shell/background-tasks-panel";
import { ErrorBoundary } from "@/components/shell/error-boundary";
import { fileTreeHandle } from "@/components/shell/file-tree-registry";
import { HintModeProvider } from "@/components/shell/hint-mode-provider";
import { RightSidebar } from "@/components/shell/right-sidebar";
import { TitleBar } from "@/components/shell/title-bar";
import { VaultSidebar } from "@/components/shell/vault-sidebar";
import { VaultWelcome } from "@/components/shell/vault-welcome";
import { WikiNavProvider } from "@/components/shell/wiki-nav-provider";
import {
	ResizableGroup,
	ResizableHandle,
	ResizablePanel,
} from "@/components/ui/resizable";
import { resolveActivePdfHandle } from "@/components/viewer";
import { WorkspaceHost } from "@/components/workspace/workspace-host";
import { WritingDialogs } from "@/components/writing/writing-dialogs";
import { useAgentCatalogPrefetch } from "@/hooks/use-agent-catalog-prefetch";
import { useAppBootstrap } from "@/hooks/use-app-bootstrap";
import { useAppShortcuts } from "@/hooks/use-app-shortcuts";
import { useUiStore, useVaultStore } from "@/hooks/use-app-stores";
import { useConfigReminders } from "@/hooks/use-config-reminders";
import { useConnectorSync } from "@/hooks/use-connector-sync";
import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import { useFeatureTour } from "@/hooks/use-feature-tour";
import { useFlushMarkdownOnClose } from "@/hooks/use-flush-markdown-on-close";
import { useLayoutModelPrefetch } from "@/hooks/use-layout-model-prefetch";
import { useMcpSync } from "@/hooks/use-mcp-sync";
import { useNativeMenuEvents } from "@/hooks/use-native-menu-events";
import { useAnyModalOverlayOpen } from "@/hooks/use-overlay-registration";
import { usePaperBackfillPrompt } from "@/hooks/use-paper-backfill-prompt";
import {
	RAIL_COLLAPSED_MAX_PX,
	RIGHT_SIDEBAR_MAX_RATIO,
	RIGHT_SIDEBAR_MIN_PX,
	SIDEBAR_MAX_RATIO,
	SIDEBAR_MIN_PX,
	useShellLayout,
} from "@/hooks/use-shell-layout";
import { useVaultFileEvents } from "@/hooks/use-vault-file-events";
import { agentDock } from "@/lib/agent/agent-dock-registry";
import {
	closeAgentTabOrWindow,
	splitAgentModePane,
	toggleAgentWindow,
} from "@/lib/agent/agent-window";
import { focusAgentComposer } from "@/lib/agent/composer-focus";
import {
	listenOpenAgentWithPrompt,
	setPendingAgentComposerPrompt,
} from "@/lib/agent/composer-seed";
import { runChatShortcut } from "@/lib/agent/selection-chat-shortcut";
import { runSelectionQuickChat } from "@/lib/agent/selection-quick-chat";
import { closeTopOverlay } from "@/lib/core/overlay-stack";
import { isMacOS, isTauri } from "@/lib/core/tauri";
import { cn } from "@/lib/core/utils";
import { doctorSetDirtyPaths } from "@/lib/doctor/api";
import {
	isCommittedRefreshPath,
	noteExternalLibraryPaths,
	noteTreePaths,
} from "@/lib/lifecycle/refresh-wave";
import { openMagicWand } from "@/lib/paper/import-actions";
import { UI_SCALE_PRESETS } from "@/lib/settings";
import { getSettings, patchSettings } from "@/lib/settings/react-store";
import {
	commitShellRailWidths,
	RAIL_RECORD_MIN_PX,
} from "@/lib/shell/layout-persist";
import {
	openSettingsWindow,
	toggleSettingsWindow,
} from "@/lib/shell/settings-window";
import {
	closeFocusedSidebarTab,
	cycleFocusedSidebarTab,
	newSidebarTab,
	trackSidebarTabInteraction,
} from "@/lib/shell/sidebar-tab-actions";
import { settleSidebarComparisons } from "@/lib/shell/sidebar-tabs";
import {
	type LayoutMode,
	layout,
	openPalette,
	setLayoutMode,
	setRightSidebarOpenState,
	setSidebarCollapsedState,
	toggleSidebar,
	uiStore,
} from "@/lib/shell/ui-store";
import { openRightTab, toggleChat } from "@/lib/shell/ui-window-actions";
import { toggleBorderlessFullscreen } from "@/lib/shell/window-fullscreen";
import {
	createNewVault,
	deleteSelectedPath,
	migrateZoteroFromWelcome,
	newWindow,
	openRecentVault,
	openRemoteVault,
	openSelectedInTerminal,
	openVault,
	refreshAll,
	removeRecent,
	revealSelectedInFinder,
} from "@/lib/vault/actions";
import { ensureSavedNodesAttached } from "@/lib/vault/remote/nodes";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { vaultStore } from "@/lib/vault/store";
import { renameMayAffectWikiTargets } from "@/lib/wiki";
import { handleExternalRename } from "@/lib/wiki/actions";
import {
	scheduleWikiRebuild,
	shouldIgnoreInternalRenameEvent,
} from "@/lib/wiki/store";
import {
	applyDiskChange,
	closeTabOrWindow,
	cycleActiveGroupTab,
	cycleActiveTab,
	dirtyVaultPaths,
	reopenClosedTab,
	splitActivePane,
	splitActivePaneDown,
} from "@/lib/workspace/actions";
import { toggleActiveMarkdownSource } from "@/lib/workspace/markdown-source-toggle";
import { workspaceStore } from "@/lib/workspace/store";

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
	} = useShellLayout(vaultPath);

	const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
	const rightSidebarOpen = useUiStore((s) => s.rightSidebarOpen);
	const immersiveReading = useUiStore((s) => s.immersiveReading);
	const agentWindowOpen = useUiStore((s) => s.agentWindowOpen);
	const initialSidebarSize = useRef(sidebarCollapsed ? 0 : initialLeftPx);
	const [agentWindowMounted, setAgentWindowMounted] = useState(false);
	const isResizingRightRef = useRef(false);

	useEffect(() => {
		if (agentWindowOpen) setAgentWindowMounted(true);
	}, [agentWindowOpen]);

	// Re-attach saved experiment nodes in the background. The workspace stays
	// on whatever vault this window opened; nodes are only remote workers.
	useEffect(() => {
		void ensureSavedNodesAttached();
	}, []);

	// The Settings window is a separate WebView. Mirror unsaved Markdown paths
	// into Host state so Doctor can reject a batch before touching any file.
	useEffect(() => {
		if (!isTauri()) return;
		let lastPayload = "";
		const sync = () => {
			const root = vaultStore.getState().vaultPath;
			if (!root || isRemoteVaultHandle(root)) return;
			const paths = dirtyVaultPaths(root).sort();
			const payload = JSON.stringify([root, paths]);
			if (payload === lastPayload) return;
			lastPayload = payload;
			void doctorSetDirtyPaths(root, paths).catch((error) => {
				console.warn("[doctor] dirty-path sync failed", error);
			});
		};
		sync();
		const unsubscribeWorkspace = workspaceStore.subscribe(sync);
		const unsubscribeVault = vaultStore.subscribe(sync);
		return () => {
			unsubscribeWorkspace();
			unsubscribeVault();
		};
	}, []);

	// Settings Doctor → main: open Agent rail with a prefilled composer prompt.
	useEffect(() => {
		if (!isTauri()) return;
		let cancelled = false;
		let unlisten: (() => void) | undefined;
		void listenOpenAgentWithPrompt((payload) => {
			const text = payload.text.trim();
			if (!text) return;
			setPendingAgentComposerPrompt(text);
			openRightTab("agent");
			void (async () => {
				try {
					const { getCurrentWindow } = await import("@tauri-apps/api/window");
					await getCurrentWindow().setFocus();
				} catch {
					// ignore
				}
			})();
		}).then((off) => {
			if (cancelled) off();
			else unlisten = off;
		});
		return () => {
			cancelled = true;
			unlisten?.();
		};
	}, []);

	// Host Vault filesystem watcher → editor reseed, tree refresh, wiki rebuild.
	useVaultFileEvents({
		vaultPath,
		onDiskChange: (absPath) => void applyDiskChange(absPath),
		onStructuralChange: (paths) => {
			noteTreePaths(paths.filter((path) => !isCommittedRefreshPath(path)));
		},
		onLibraryChange: noteExternalLibraryPaths,
		onWikiChange: scheduleWikiRebuild,
		shouldIgnoreEvent: shouldIgnoreInternalRenameEvent,
		onExternalRename: (rename, payload) => {
			if (renameMayAffectWikiTargets(payload.paths)) {
				void handleExternalRename(rename);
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
	useFlushMarkdownOnClose();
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

	// Persist a completed user resize into the active layout's width slot.
	// Ratios are stored as fractions of the window width — the same base
	// the restore path (railPxFromRatio) uses — so measured panel px map
	// 1:1 onto the saved values. Sub-threshold px (rails dragged shut)
	// keep the previously remembered width.
	const commitUserRailPx = (leftPx?: number, rightPx?: number) => {
		if (uiStore.getState().immersiveReading) return;
		const ratio = (px?: number) =>
			px !== undefined && px >= RAIL_RECORD_MIN_PX
				? px / window.innerWidth
				: undefined;
		commitShellRailWidths(
			{ leftRatio: ratio(leftPx), rightRatio: ratio(rightPx) },
			uiStore.getState().lastAppliedPreset ?? "custom",
			window.innerWidth,
		);
	};
	// Double-click resets the adjacent rail to its session default via an
	// imperative resize (isUserInteraction stays false), so persist the
	// known reset target directly instead of racing a DOM read-back.
	const commitRailReset = (side: "left" | "right") => {
		if (side === "right" && uiStore.getState().layoutMode !== "reading") {
			setLayoutMode("custom");
		}
		commitUserRailPx(
			side === "left" ? initialLeftPx : undefined,
			side === "right" ? initialRightPx : undefined,
		);
	};

	return (
		<HintModeProvider>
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
							onLayoutChanged={(_nextLayout, meta) => {
								// Only genuine user resizes (drag release / keyboard) update
								// the remembered widths; mount echoes, window resizes and
								// programmatic preset applies are filtered out here.
								if (!meta.isUserInteraction) return;
								// Only user resize of the right (Agent) rail transitions the
								// layout into custom. The left Vault sidebar is independent of
								// Agent / Notes presets.
								if (
									isResizingRightRef.current &&
									uiStore.getState().layoutMode !== "reading"
								) {
									setLayoutMode("custom");
								}
								isResizingRightRef.current = false;
								requestAnimationFrame(() => {
									if (isResizingRightRef.current) return;
									const size = rightSidebarPanelRef.current?.getSize();
									if (size) settleSidebarComparisons(size.inPixels);
								});
								commitUserRailPx(
									vaultPath
										? sidebarPanelRef.current?.getSize().inPixels
										: undefined,
									rightSidebarPanelRef.current?.getSize().inPixels,
								);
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
											// Only mark collapsed after a real collapse, never mid-drag.
											if (size.inPixels <= RAIL_COLLAPSED_MAX_PX) {
												setSidebarCollapsedState(true);
											} else if (size.inPixels >= RAIL_RECORD_MIN_PX) {
												setSidebarCollapsedState(false);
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
													<AgentHistorySidebar active={agentWindowOpen} />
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
										className={cn(
											sidebarCollapsed && "pointer-events-none opacity-0",
											sidebarCollapsed && !agentWindowOpen && "w-0",
										)}
										disabled={sidebarCollapsed}
										onDoubleClick={() => commitRailReset("left")}
										onPointerDown={() => {
											stopRailTransition();
											isResizingRightRef.current = false;
										}}
										onKeyDown={() => {
											stopRailTransition();
											isResizingRightRef.current = false;
										}}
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
												<WritingDialogs />
											</div>
											{agentWindowMounted ? (
												<div
													className={cn(
														"absolute inset-0 min-h-0",
														!agentWindowOpen && "hidden",
													)}
												>
													<AgentWorkspace />
												</div>
											) : null}
										</div>
									)}
								</div>
							</ResizablePanel>

							{/* Right sidebar: always mounted + collapsible (same as left).
							    Its Separator stays mounted too (see the left rail above). */}
							<ResizableHandle
								className={cn(
									!rightSidebarOpen && "pointer-events-none w-0 opacity-0",
								)}
								disabled={!rightSidebarOpen}
								onDoubleClick={() => commitRailReset("right")}
								onPointerDown={() => {
									stopRailTransition();
									isResizingRightRef.current = true;
								}}
								onKeyDown={() => {
									stopRailTransition();
									isResizingRightRef.current = true;
								}}
							/>
							<ResizablePanel
								id="right-sidebar"
								panelRef={rightSidebarPanelRef}
								defaultSize={rightSidebarOpen ? initialRightPx : 0}
								minSize={RIGHT_SIDEBAR_MIN_PX}
								maxSize={`${Math.round(RIGHT_SIDEBAR_MAX_RATIO * 100)}%`}
								collapsible
								collapsedSize={0}
								groupResizeBehavior="preserve-pixel-size"
								className="min-h-0 overflow-hidden"
								onResize={(size) => {
									if (isRailTransitioning()) return;
									if (size.inPixels <= RAIL_COLLAPSED_MAX_PX) {
										setRightSidebarOpenState(false);
									} else if (size.inPixels >= RAIL_RECORD_MIN_PX) {
										setRightSidebarOpenState(true);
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
					<OnboardingRoot />
				</div>
			</WikiNavProvider>
		</HintModeProvider>
	);
}
