/**
 * Rail layout controller: bridges `chromeLayoutStore` (pure persisted prefs +
 * Base/Overlay projection) to `react-resizable-panels` imperative panel refs
 * and ResizeObserver viewport clamping.
 */

import { type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
import { usePanelRef } from "react-resizable-panels";
import { errorText } from "@/lib/core/error";
import {
	applyShellPreset,
	chromeLayoutStore,
	commitRailWidths,
	deriveEffectiveShell,
	type EffectiveShellState,
	getChromeLayout,
	getTransientOverlays,
	LEFT_RAIL_LIMITS,
	RAIL_COLLAPSED_MAX_PX,
	RAIL_RECORD_MIN_PX,
	RIGHT_RAIL_LIMITS,
	RIGHT_SIDEBAR_MAX_RATIO,
	RIGHT_SIDEBAR_MIN_PX,
	SIDEBAR_MAX_RATIO,
	SIDEBAR_MIN_PX,
	setImmersiveOverlay,
	setLeftRailOpen,
	setReadingMaximized,
	setRightRailOpen,
	resetRailWidth as storeResetRailWidth,
} from "@/lib/layout";
import { MOTION_MS, prefersReducedMotion } from "@/lib/platform/motion";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import type { LayoutPresetMode } from "@/lib/shell/layout-presets";
import {
	registerLayoutController,
	setRightRailSlidingOut,
	startUiChromeSync,
	uiStore,
} from "@/lib/shell/ui-store";
import {
	readBorderlessFullscreen,
	setBorderlessFullscreen,
} from "@/lib/shell/window-fullscreen";
import { setNotesSplit, toggleNotesSplit } from "@/lib/workspace/actions";
import { dockHandle } from "@/lib/workspace/dock-registry";
import {
	relayoutSidebarDock,
	settleSidebarComparisons,
} from "@/lib/workspace/sidebar-tabs";
import { getActiveTabId, getTabs } from "@/lib/workspace/store";
import { tabHasNotesSplit, tabNotesEligible } from "@/lib/workspace/tabs";
import { resolveActivePdfTabId } from "@/lib/workspace/viewer/pdf-viewer-registry";

export {
	RAIL_COLLAPSED_MAX_PX,
	RAIL_RECORD_MIN_PX,
	RIGHT_SIDEBAR_MAX_RATIO,
	RIGHT_SIDEBAR_MIN_PX,
	SIDEBAR_MAX_RATIO,
	SIDEBAR_MIN_PX,
};

export const SHELL_RAIL_DRAGGING_CLASS = "agentero-rail-dragging";

type ShellLayout = {
	groupElementRef: RefObject<HTMLDivElement | null>;
	sidebarPanelRef: ReturnType<typeof usePanelRef>;
	rightSidebarPanelRef: ReturnType<typeof usePanelRef>;
	sourcePanelRef: ReturnType<typeof usePanelRef>;
	sidebarAsideRef: RefObject<HTMLElement | null>;
	editorPaneRef: RefObject<HTMLDivElement | null>;
	/** Last expanded rail widths in px (kept up to date for UI consumers). */
	leftWidthPxRef: RefObject<number>;
	rightWidthPxRef: RefObject<number>;
	/** Restored boot widths for initial frozen panel `defaultSize`. */
	initialLeftPx: number;
	initialRightPx: number;
	isRailTransitioning: () => boolean;
	stopRailTransition: () => void;
	beginRailDrag: () => void;
	handleUserLayoutChanged: (
		nextLayout: Record<string, number>,
		hasLeftRail: boolean,
	) => void;
	resetRailWidth: (side: "left" | "right") => void;
};

const RAIL_TRANSITION = "data-animating-rail";
/** Width the right rail keeps while closing so content doesn't reflow mid-slide. */
const RAIL_WIDTH_VAR = "--rail-transition-width";
const RAIL_TRANSITION_SETTLE_MS = 32;

function viewportWidth(): number {
	return typeof window !== "undefined" ? window.innerWidth : 1280;
}

function measureGroupAvailablePx(groupEl: HTMLDivElement | null): number {
	if (!groupEl) return 0;
	const groupWidth =
		groupEl.getBoundingClientRect().width || groupEl.clientWidth;
	if (groupWidth <= 0) return 0;
	let separatorsWidth = 0;
	for (const child of Array.from(groupEl.children)) {
		if (child instanceof HTMLElement && child.hasAttribute("data-separator")) {
			separatorsWidth +=
				child.getBoundingClientRect().width || child.offsetWidth || 0;
		}
	}
	return Math.max(0, groupWidth - separatorsWidth);
}

function effectiveChanged(
	a: EffectiveShellState,
	b: EffectiveShellState,
): boolean {
	return (
		a.leftOpen !== b.leftOpen ||
		Math.abs(a.leftPx - b.leftPx) > 1 ||
		a.rightOpen !== b.rightOpen ||
		Math.abs(a.rightPx - b.rightPx) > 1 ||
		a.dockMaximized !== b.dockMaximized ||
		a.chromeHidden !== b.chromeHidden
	);
}

export function useShellLayout(vaultPath: string | null = null): ShellLayout {
	const groupElementRef = useRef<HTMLDivElement>(null);
	const sidebarPanelRef = usePanelRef();
	const rightSidebarPanelRef = usePanelRef();
	const sourcePanelRef = usePanelRef();
	const sidebarAsideRef = useRef<HTMLElement>(null);
	const editorPaneRef = useRef<HTMLDivElement>(null);

	const bootEffective = useMemo(
		() =>
			deriveEffectiveShell(
				getChromeLayout(),
				getTransientOverlays(),
				viewportWidth(),
			),
		[],
	);

	const leftWidthPxRef = useRef(bootEffective.leftPx);
	const rightWidthPxRef = useRef(bootEffective.rightPx);
	const appliedEffectiveRef = useRef<EffectiveShellState>(bootEffective);
	const observedGroupPxRef = useRef({
		left: bootEffective.leftOpen ? bootEffective.leftPx : 0,
		right: bootEffective.rightOpen ? bootEffective.rightPx : 0,
	});
	const draggingRailRef = useRef(false);

	const controller = useMemo(() => {
		let railTimer: number | undefined;
		let rightCloseTimer: number | undefined;
		let suppressStoreSync = false;
		const isRailTransitioning = () => railTimer !== undefined;

		const clearRightCloseTimer = () => {
			if (rightCloseTimer !== undefined) {
				window.clearTimeout(rightCloseTimer);
				rightCloseTimer = undefined;
			}
			setRightRailSlidingOut(false);
		};

		const clearRailTransition = () => {
			const group = groupElementRef.current;
			group?.removeAttribute(RAIL_TRANSITION);
			group?.style.removeProperty(RAIL_WIDTH_VAR);
		};

		const stopRailTransition = () => {
			if (railTimer !== undefined) {
				window.clearTimeout(railTimer);
				railTimer = undefined;
			}
			clearRailTransition();
		};

		const beginRailTransition = (pinPx?: number) => {
			if (railTimer !== undefined) window.clearTimeout(railTimer);
			const group = groupElementRef.current;
			if (group) {
				if (pinPx === undefined) group.style.removeProperty(RAIL_WIDTH_VAR);
				else group.style.setProperty(RAIL_WIDTH_VAR, `${Math.round(pinPx)}px`);
				group.setAttribute(RAIL_TRANSITION, "");
			}
			railTimer = window.setTimeout(() => {
				railTimer = undefined;
				clearRailTransition();
			}, MOTION_MS.normal + RAIL_TRANSITION_SETTLE_MS);
		};

		const syncLeftPanel = (open: boolean, widthPx: number, animate = false) => {
			const panel = sidebarPanelRef.current;
			if (animate && !prefersReducedMotion()) beginRailTransition();
			else stopRailTransition();
			if (panel) {
				try {
					if (!open) panel.collapse();
					else panel.resize(widthPx);
				} catch {
					// Panel may not be mounted on welcome screen.
				}
			}
			leftWidthPxRef.current = widthPx;
			observedGroupPxRef.current.left = open ? widthPx : 0;
		};

		const syncRightPanel = (
			open: boolean,
			widthPx: number,
			animate = false,
		) => {
			clearRightCloseTimer();
			const panel = rightSidebarPanelRef.current;
			const sliding = Boolean(panel) && animate && !prefersReducedMotion();
			const pinPx = !open
				? (panel?.getSize().inPixels ?? rightWidthPxRef.current)
				: widthPx;
			if (sliding) {
				beginRailTransition(pinPx);
				if (open) relayoutSidebarDock(widthPx);
			} else {
				stopRailTransition();
			}
			if (panel) {
				try {
					if (!open) panel.collapse();
					else panel.resize(widthPx);
				} catch {
					// ignore
				}
				if (!open && sliding) {
					setRightRailSlidingOut(true);
					rightCloseTimer = window.setTimeout(() => {
						rightCloseTimer = undefined;
						setRightRailSlidingOut(false);
					}, MOTION_MS.normal);
				}
			}
			rightWidthPxRef.current = widthPx;
			observedGroupPxRef.current.right = open ? widthPx : 0;
		};

		const syncAllPanelsFromStore = () => {
			const next = deriveEffectiveShell(
				getChromeLayout(),
				getTransientOverlays(),
				viewportWidth(),
			);
			syncLeftPanel(next.leftOpen, next.leftPx, false);
			syncRightPanel(next.rightOpen, next.rightPx, false);
			appliedEffectiveRef.current = next;
		};

		const applyEffectiveDelta = (
			next: EffectiveShellState,
			opts?: { animateLeft?: boolean; animateRight?: boolean },
		) => {
			const prev = appliedEffectiveRef.current;
			if (!effectiveChanged(prev, next)) {
				appliedEffectiveRef.current = next;
				return;
			}
			appliedEffectiveRef.current = next;
			const leftChanged =
				prev.leftOpen !== next.leftOpen ||
				(next.leftOpen && Math.abs(prev.leftPx - next.leftPx) > 1);
			const rightChanged =
				prev.rightOpen !== next.rightOpen ||
				(next.rightOpen && Math.abs(prev.rightPx - next.rightPx) > 1);
			if (leftChanged) {
				syncLeftPanel(next.leftOpen, next.leftPx, Boolean(opts?.animateLeft));
			}
			if (rightChanged) {
				syncRightPanel(
					next.rightOpen,
					next.rightPx,
					Boolean(opts?.animateRight),
				);
			}
		};

		const setLeftCollapsed = (collapsed: boolean, animate = false) => {
			if (getTransientOverlays().immersive) return;
			suppressStoreSync = true;
			try {
				if (!collapsed && getChromeLayout().readingMaximized) {
					dockHandle()?.exitMaximizedPanel();
				}
				setLeftRailOpen(!collapsed);
			} finally {
				suppressStoreSync = false;
			}
			const next = deriveEffectiveShell(
				getChromeLayout(),
				getTransientOverlays(),
				viewportWidth(),
			);
			applyEffectiveDelta(next, { animateLeft: animate });
		};

		const setRightCollapsed = (collapsed: boolean, animate = false) => {
			if (getTransientOverlays().immersive) return;
			suppressStoreSync = true;
			try {
				if (!collapsed && getChromeLayout().readingMaximized) {
					dockHandle()?.exitMaximizedPanel();
				}
				setRightRailOpen(!collapsed);
			} finally {
				suppressStoreSync = false;
			}
			const next = deriveEffectiveShell(
				getChromeLayout(),
				getTransientOverlays(),
				viewportWidth(),
			);
			applyEffectiveDelta(next, { animateRight: animate });
		};

		const resetRailWidth = (side: "left" | "right") => {
			if (getTransientOverlays().immersive) return;
			stopRailTransition();
			suppressStoreSync = true;
			try {
				storeResetRailWidth(side);
			} finally {
				suppressStoreSync = false;
			}
			const next = deriveEffectiveShell(
				getChromeLayout(),
				getTransientOverlays(),
				viewportWidth(),
			);
			appliedEffectiveRef.current = next;
			if (side === "left") {
				syncLeftPanel(next.leftOpen, next.leftPx, false);
			} else {
				syncRightPanel(next.rightOpen, next.rightPx, false);
			}
		};

		const applyLayoutMode = (mode: LayoutPresetMode) => {
			if (getTransientOverlays().immersive) return;
			if (mode === "reading") {
				const isReading =
					getChromeLayout().readingMaximized ||
					Boolean(dockHandle()?.isMaximizedPanel());
				if (isReading) {
					dockHandle()?.exitMaximizedPanel();
					setReadingMaximized(false);
				} else {
					setReadingMaximized(true);
					dockHandle()?.maximizeActivePanel();
				}
				return;
			}
			if (dockHandle()?.isMaximizedPanel()) {
				dockHandle()?.exitMaximizedPanel();
			}
			if (mode === "notes") setNotesSplit(true, { preserveLayoutMode: true });
			else setNotesSplit(false, { preserveLayoutMode: true });
			applyShellPreset(mode);
		};

		type ImmersiveSnapshot = {
			maximized: boolean;
			activePanelId: string | null;
			fullscreen: boolean;
		};
		let groupSizes: { restore: () => void; dispose: () => void } | undefined;
		let immersiveSnapshot: ImmersiveSnapshot | null = null;
		let immersivePhase: "idle" | "entering" | "exiting" = "idle";
		let exitAfterEnter = false;
		let stopFullscreenWatch: (() => void) | null = null;
		let fullscreenWatchEpoch = 0;

		const armFullscreenWatch = async () => {
			const epoch = ++fullscreenWatchEpoch;
			stopFullscreenWatch?.();
			stopFullscreenWatch = null;
			if (!isTauri()) return;
			const { getCurrentWindow } = await import("@tauri-apps/api/window");
			let sawFullscreen = await readBorderlessFullscreen();
			const unlisten = await getCurrentWindow().onResized(() => {
				if (!uiStore.getState().immersiveReading || immersivePhase !== "idle") {
					return;
				}
				void readBorderlessFullscreen().then((full) => {
					if (full) {
						sawFullscreen = true;
						return;
					}
					if (sawFullscreen) void exitImmersive(false);
				});
			});
			if (
				epoch !== fullscreenWatchEpoch ||
				!uiStore.getState().immersiveReading
			) {
				unlisten();
				return;
			}
			stopFullscreenWatch = () => {
				unlisten();
			};
		};

		const enterImmersive = async () => {
			if (uiStore.getState().immersiveReading || immersivePhase !== "idle")
				return;
			immersivePhase = "entering";
			groupSizes?.dispose();
			groupSizes = dockHandle()?.isMaximizedPanel()
				? undefined
				: dockHandle()?.captureGroupSizes?.();
			const fullscreen = await readBorderlessFullscreen();
			immersiveSnapshot = {
				maximized: Boolean(dockHandle()?.isMaximizedPanel()),
				activePanelId: getActiveTabId(),
				fullscreen,
			};
			if (document.activeElement instanceof HTMLElement)
				document.activeElement.blur();
			setImmersiveOverlay(true);
			if (!immersiveSnapshot.maximized)
				dockHandle()?.maximizeActivePanel(resolveActivePdfTabId() ?? undefined);
			try {
				if (await setBorderlessFullscreen(true)) await armFullscreenWatch();
				else exitAfterEnter = true;
			} catch (error) {
				notifyError(errorText(error));
				exitAfterEnter = true;
			} finally {
				immersivePhase = "idle";
				if (exitAfterEnter) {
					exitAfterEnter = false;
					await exitImmersive(true);
				}
			}
		};

		const exitImmersive = async (restoreFullscreen: boolean) => {
			if (!uiStore.getState().immersiveReading) return;
			if (immersivePhase === "entering") {
				exitAfterEnter = true;
				return;
			}
			if (immersivePhase === "exiting") return;
			immersivePhase = "exiting";
			fullscreenWatchEpoch += 1;
			stopFullscreenWatch?.();
			stopFullscreenWatch = null;
			const snapshot = immersiveSnapshot;
			immersiveSnapshot = null;
			if (snapshot) {
				if (restoreFullscreen) {
					await setBorderlessFullscreen(snapshot.fullscreen);
				}
				if (!snapshot.maximized) {
					dockHandle()?.exitMaximizedPanel();
					if (snapshot.activePanelId)
						dockHandle()?.activatePanel?.(snapshot.activePanelId);
				}
			}
			setImmersiveOverlay(false);
			groupSizes?.restore();
			immersivePhase = "idle";
		};

		const toggleImmersiveReading = () => {
			if (uiStore.getState().immersiveReading) void exitImmersive(true);
			else void enterImmersive();
		};

		const dispose = () => {
			clearRightCloseTimer();
			stopRailTransition();
			groupSizes?.dispose();
			groupSizes = undefined;
			fullscreenWatchEpoch += 1;
			stopFullscreenWatch?.();
			stopFullscreenWatch = null;
			if (immersivePhase === "entering") exitAfterEnter = true;
			else if (uiStore.getState().immersiveReading) void exitImmersive(true);
		};

		const focusSidebar = () => {
			const { agentWindowOpen, sidebarCollapsed } = uiStore.getState();
			if (sidebarCollapsed || !agentWindowOpen) {
				setLeftCollapsed(false, agentWindowOpen);
			}
			requestAnimationFrame(() => {
				sidebarAsideRef.current
					?.querySelector<HTMLElement>(
						uiStore.getState().agentWindowOpen
							? "[data-agent-sidebar] button"
							: "button",
					)
					?.focus({ preventScroll: true });
			});
		};

		const focusEditorPane = () => {
			editorPaneRef.current
				?.querySelector<HTMLElement>("[contenteditable='true']")
				?.focus();
		};

		const focusNotesEditor = () => {
			const tab = getTabs().find((t) => t.id === getActiveTabId());
			if (tab && tabNotesEligible(tab) && !tabHasNotesSplit(getTabs(), tab)) {
				toggleNotesSplit();
			}
			requestAnimationFrame(() => {
				requestAnimationFrame(() => {
					const root = editorPaneRef.current;
					if (!root) return;
					const editables = root.querySelectorAll<HTMLElement>(
						"[contenteditable='true']",
					);
					const target = editables[editables.length - 1] ?? editables[0];
					target?.focus();
				});
			});
		};

		const onExternalStoreChange = (
			next: EffectiveShellState,
			animateRight: boolean,
		) => {
			if (!suppressStoreSync) applyEffectiveDelta(next, { animateRight });
		};

		return {
			setLeftCollapsed,
			setRightCollapsed,
			resetRailWidth,
			isRailTransitioning,
			stopRailTransition,
			applyEffectiveDelta,
			onExternalStoreChange,
			syncAllPanelsFromStore,
			applyLayoutMode,
			toggleImmersiveReading,
			dispose,
			focusSidebar,
			focusEditorPane,
			focusNotesEditor,
		};
	}, [sidebarPanelRef, rightSidebarPanelRef]);

	const endRailDrag = useCallback(() => {
		draggingRailRef.current = false;
		document.body.classList.remove(SHELL_RAIL_DRAGGING_CLASS);
	}, []);

	const beginRailDrag = () => {
		controller.stopRailTransition();
		if (draggingRailRef.current) return;
		draggingRailRef.current = true;
		document.body.classList.add(SHELL_RAIL_DRAGGING_CLASS);
		const finish = () => {
			endRailDrag();
			window.removeEventListener("pointerup", finish);
			window.removeEventListener("pointercancel", finish);
			window.removeEventListener("blur", finish);
		};
		window.addEventListener("pointerup", finish, { once: true });
		window.addEventListener("pointercancel", finish, { once: true });
		window.addEventListener("blur", finish, { once: true });
	};

	const handleUserLayoutChanged = (
		nextLayout: Record<string, number>,
		hasLeftRail: boolean,
	) => {
		endRailDrag();
		if (getTransientOverlays().immersive) return;
		const availablePx = measureGroupAvailablePx(groupElementRef.current);
		const measureSide = (
			id: "sidebar" | "right-sidebar",
			panel: ReturnType<typeof usePanelRef>["current"],
		): number | undefined => {
			const pct = nextLayout[id];
			if (typeof pct === "number" && Number.isFinite(pct) && availablePx > 0) {
				return Math.round((pct / 100) * availablePx);
			}
			return panel?.getSize().inPixels;
		};

		const measuredLeft = hasLeftRail
			? measureSide("sidebar", sidebarPanelRef.current)
			: undefined;
		const measuredRight = measureSide(
			"right-sidebar",
			rightSidebarPanelRef.current,
		);

		const leftChanged =
			measuredLeft !== undefined &&
			Math.abs(measuredLeft - observedGroupPxRef.current.left) > 1;
		const rightChanged =
			measuredRight !== undefined &&
			Math.abs(measuredRight - observedGroupPxRef.current.right) > 1;

		if (!leftChanged && !rightChanged) return;

		const delta: {
			leftPx?: number;
			rightPx?: number;
			leftCollapsed?: boolean;
			rightCollapsed?: boolean;
		} = {};

		if (leftChanged && measuredLeft !== undefined) {
			observedGroupPxRef.current.left = measuredLeft;
			if (measuredLeft <= RAIL_COLLAPSED_MAX_PX) {
				delta.leftCollapsed = true;
			} else if (measuredLeft >= RAIL_RECORD_MIN_PX) {
				delta.leftPx = measuredLeft;
				leftWidthPxRef.current = measuredLeft;
			}
		}

		if (rightChanged && measuredRight !== undefined) {
			observedGroupPxRef.current.right = measuredRight;
			if (measuredRight <= RAIL_COLLAPSED_MAX_PX) {
				delta.rightCollapsed = true;
			} else if (measuredRight >= RAIL_RECORD_MIN_PX) {
				delta.rightPx = measuredRight;
				rightWidthPxRef.current = measuredRight;
			}
		}

		commitRailWidths(delta);
		appliedEffectiveRef.current = deriveEffectiveShell(
			getChromeLayout(),
			getTransientOverlays(),
			viewportWidth(),
		);

		if (
			rightChanged &&
			measuredRight !== undefined &&
			measuredRight >= RAIL_RECORD_MIN_PX
		) {
			requestAnimationFrame(() => {
				if (!draggingRailRef.current) settleSidebarComparisons(measuredRight);
			});
		}
	};

	useEffect(() => {
		registerLayoutController(controller);
		return () => {
			endRailDrag();
			controller.dispose();
			registerLayoutController(null);
		};
	}, [controller, endRailDrag]);

	// Keep panels synced with external chromeLayoutStore mutations (cross-window
	// `layout:chrome-changed`, `setAgentWindowOpen`, `applyLayoutMode`, etc.).
	useEffect(() => {
		return chromeLayoutStore.subscribe((state, previous) => {
			const next = deriveEffectiveShell(
				state.chrome,
				state.overlays,
				viewportWidth(),
			);
			controller.onExternalStoreChange(
				next,
				state.overlays.bottomAgent?.viewId !==
					previous.overlays.bottomAgent?.viewId,
			);
		});
	}, [controller]);

	// When switching between WelcomeCenter and a Vault, reconcile BOTH left and
	// right panels after Panel mount/registration completes.
	useEffect(() => {
		if (!vaultPath) return;
		const frame = requestAnimationFrame(() => {
			controller.syncAllPanelsFromStore();
		});
		return () => cancelAnimationFrame(frame);
	}, [vaultPath, controller]);

	// Re-clamp rendered widths when the window or PanelGroup resizes (including
	// async macOS window restore/maximize) without mutating persisted desired widths.
	useEffect(() => {
		const el = groupElementRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		let frame = 0;
		const observer = new ResizeObserver(() => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				frame = 0;
				if (draggingRailRef.current || controller.isRailTransitioning()) return;
				const next = deriveEffectiveShell(
					getChromeLayout(),
					getTransientOverlays(),
					viewportWidth(),
				);
				appliedEffectiveRef.current = next;
				if (next.leftOpen && sidebarPanelRef.current) {
					const actual = sidebarPanelRef.current.getSize().inPixels;
					if (Math.abs(actual - next.leftPx) > 1) {
						try {
							sidebarPanelRef.current.resize(next.leftPx);
							leftWidthPxRef.current = next.leftPx;
							observedGroupPxRef.current.left = next.leftPx;
						} catch {
							// ignore
						}
					}
				}
				if (next.rightOpen && rightSidebarPanelRef.current) {
					const actual = rightSidebarPanelRef.current.getSize().inPixels;
					if (Math.abs(actual - next.rightPx) > 1) {
						try {
							rightSidebarPanelRef.current.resize(next.rightPx);
							rightWidthPxRef.current = next.rightPx;
							observedGroupPxRef.current.right = next.rightPx;
						} catch {
							// ignore
						}
					}
				}
			});
		});
		observer.observe(el);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
		};
	}, [controller, sidebarPanelRef, rightSidebarPanelRef]);

	useEffect(() => startUiChromeSync(), []);

	return {
		groupElementRef,
		sidebarPanelRef,
		rightSidebarPanelRef,
		sourcePanelRef,
		sidebarAsideRef,
		editorPaneRef,
		leftWidthPxRef,
		rightWidthPxRef,
		initialLeftPx: bootEffective.leftPx,
		initialRightPx: bootEffective.rightPx,
		isRailTransitioning: controller.isRailTransitioning,
		stopRailTransition: controller.stopRailTransition,
		beginRailDrag,
		handleUserLayoutChanged,
		resetRailWidth: controller.resetRailWidth,
	};
}

export { LEFT_RAIL_LIMITS, RIGHT_RAIL_LIMITS };
