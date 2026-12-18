/**
 * App shell UI state (zustand vanilla): mirrors derived rail/mode state from
 * `chromeLayoutStore`, and owns dialogs, palette, and one-shot open signals.
 */

import { createStore } from "zustand/vanilla";
import {
	applyShellPreset,
	chromeLayoutStore,
	clearActivePreset,
	deriveEffectiveShell,
	patchChromeLayout,
	setAgentWindowOverlay,
	setReadingMaximized,
	setRightRailOpen,
} from "@/lib/layout";
import type { PaperSearchGroup, SkillDiscovery } from "@/lib/paper/lookup";
import type { PaletteMode } from "@/lib/shell/commands/types";
import type { LayoutPresetMode } from "@/lib/shell/layout-presets";

/** Views that may live in a singleton native feature window (right-rail popouts). */
export type FeatureViewType = "agent" | "annotations";
/** Layout presets plus the free-form arrangement after any manual change. */
export type LayoutMode = LayoutPresetMode | "custom";

/** A title-search result set awaiting the user's pick, plus its destination. */
export type PaperSearchDraftGroup = PaperSearchGroup & {
	parentDir: string;
	/** Host search still in flight — dialog shows shimmer skeletons. */
	pending?: boolean;
};

type UiStore = {
	sidebarCollapsed: boolean;
	/** Last layout preset selected from the title-bar menu. */
	layoutMode: LayoutMode;
	/**
	 * Session-only immersive reading. Hides chrome and owns the window
	 * fullscreen flag until Esc. Not the same as the Reading layout preset.
	 */
	immersiveReading: boolean;
	rightSidebarOpen: boolean;
	/**
	 * True while the right rail is in its 200ms close slide animation so
	 * content stays painted until the panel finishes collapsing.
	 */
	rightRailSlidingOut: boolean;
	/**
	 * Whole-window Agent workspace: the left rail lists ACP history and the
	 * center Dockview owns one tab per conversation. Session-only.
	 */
	agentWindowOpen: boolean;
	/** Keep AgentPanel mounted when switching right-rail tabs. */
	agentPanelMounted: boolean;
	/**
	 * Feature views currently living in a singleton native window.
	 * Main window uses this to focus the popout instead of only expanding the rail.
	 */
	featurePoppedOut: Partial<Record<FeatureViewType, boolean>>;
	/** Increment to open magic-wand popover (⇧⌘I). */
	lookupOpenSignal: number;
	/** Zotero one-click migration dialog. */
	zoteroOpen: boolean;
	/**
	 * Vault-relative folder captured with the migration dialog.
	 * Null keeps the folder remembered from the last migration.
	 */
	zoteroParentDir: string | null;
	/** AlphaXiv library import dialog. */
	alphaxivOpen: boolean;
	/**
	 * Vault-relative folder captured with the AlphaXiv dialog.
	 * Null keeps the current lookup folder at import time.
	 */
	alphaxivParentDir: string | null;
	/** Zotero bidirectional sync dialog. */
	zoteroSyncOpen: boolean;
	commandOpen: boolean;
	commandMode: PaletteMode;
	settingsOpen: boolean;
	/**
	 * Vault-relative path of the retained Library preview (null = none).
	 * The left Paper Info panel previews this paper so users can inspect it
	 * without opening the row. Cleared when its Library context changes.
	 */
	hoveredPaperPath: string | null;
	skillImportDraft: SkillDiscovery[] | null;
	/** Title-search candidates queued for the picker; the head is shown first. */
	paperSearchDraft: PaperSearchDraftGroup[] | null;
};

function currentViewportWidth(): number {
	return typeof window !== "undefined" ? window.innerWidth : 1280;
}

function initialDerivedState() {
	const { chrome, overlays } = chromeLayoutStore.getState();
	const effective = deriveEffectiveShell(
		chrome,
		overlays,
		currentViewportWidth(),
	);
	return {
		sidebarCollapsed: !effective.leftOpen,
		layoutMode: effective.layoutMode,
		immersiveReading: overlays.immersive,
		rightSidebarOpen: effective.rightOpen,
		agentWindowOpen: overlays.agentWindow,
	};
}

export const uiStore = createStore<UiStore>(() => ({
	...initialDerivedState(),
	rightRailSlidingOut: false,
	agentPanelMounted: false,
	featurePoppedOut: {},
	lookupOpenSignal: 0,
	zoteroOpen: false,
	zoteroParentDir: null,
	alphaxivOpen: false,
	alphaxivParentDir: null,
	zoteroSyncOpen: false,
	commandOpen: false,
	commandMode: "go",
	settingsOpen: false,
	hoveredPaperPath: null,
	skillImportDraft: null,
	paperSearchDraft: null,
}));

export function syncUiFromChrome(): void {
	const { chrome, overlays } = chromeLayoutStore.getState();
	const effective = deriveEffectiveShell(
		chrome,
		overlays,
		currentViewportWidth(),
	);
	const current = uiStore.getState();
	const nextCollapsed = !effective.leftOpen;
	if (
		current.sidebarCollapsed === nextCollapsed &&
		current.rightSidebarOpen === effective.rightOpen &&
		current.layoutMode === effective.layoutMode &&
		current.immersiveReading === overlays.immersive &&
		current.agentWindowOpen === overlays.agentWindow
	) {
		return;
	}
	uiStore.setState({
		sidebarCollapsed: nextCollapsed,
		rightSidebarOpen: effective.rightOpen,
		layoutMode: effective.layoutMode,
		immersiveReading: overlays.immersive,
		agentWindowOpen: overlays.agentWindow,
	});
}

let chromeSyncHolders = 0;
let chromeSyncUnsub: (() => void) | null = null;

/**
 * Subscribe `uiStore`'s derived rail/mode fields to `chromeLayoutStore`.
 * Ref-counted so `main.tsx` boot and shell hooks can each hold a disposer
 * without import-time leaks.
 */
export function startUiChromeSync(): () => void {
	syncUiFromChrome();
	chromeSyncHolders += 1;
	if (!chromeSyncUnsub) {
		chromeSyncUnsub = chromeLayoutStore.subscribe(syncUiFromChrome);
	}
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		chromeSyncHolders = Math.max(0, chromeSyncHolders - 1);
		if (chromeSyncHolders === 0 && chromeSyncUnsub) {
			chromeSyncUnsub();
			chromeSyncUnsub = null;
		}
	};
}

export function setRightRailSlidingOut(sliding: boolean): void {
	if (uiStore.getState().rightRailSlidingOut === sliding) return;
	uiStore.setState({ rightRailSlidingOut: sliding });
}

export function setLayoutMode(layoutMode: LayoutMode): void {
	if (layoutMode === "reading") {
		setReadingMaximized(true);
		return;
	}
	if (layoutMode === "agent" || layoutMode === "notes") {
		applyShellPreset(layoutMode);
		return;
	}
	const { chrome } = chromeLayoutStore.getState();
	if (chrome.readingMaximized) {
		patchChromeLayout({ readingMaximized: false, activePreset: "none" });
	} else {
		clearActivePreset();
	}
}

export function setRightSidebarOpenState(open: boolean): void {
	setRightRailOpen(open);
}

export function setAgentWindowOpen(open: boolean): void {
	if (uiStore.getState().agentWindowOpen === open) return;
	setAgentWindowOverlay(open);
}

export function setAgentPanelMounted(mounted: boolean): void {
	uiStore.setState({ agentPanelMounted: mounted });
}

export function bumpLookupOpenSignal(): void {
	uiStore.setState((s) => ({ lookupOpenSignal: s.lookupOpenSignal + 1 }));
}

/** Blank means the dialog should keep its own default destination. */
function capturedImportDir(parentDir?: string | null): string | null {
	const trimmed = parentDir?.trim();
	return trimmed || null;
}

export function setZoteroOpen(open: boolean, parentDir?: string | null): void {
	uiStore.setState({
		zoteroOpen: open,
		zoteroParentDir: open ? capturedImportDir(parentDir) : null,
	});
}

export function setAlphaXivOpen(
	open: boolean,
	parentDir?: string | null,
): void {
	uiStore.setState({
		alphaxivOpen: open,
		alphaxivParentDir: open ? capturedImportDir(parentDir) : null,
	});
}

export function setZoteroSyncOpen(open: boolean): void {
	uiStore.setState({ zoteroSyncOpen: open });
}

export function setCommandOpen(open: boolean): void {
	uiStore.setState({ commandOpen: open });
}

export function openPalette(mode: PaletteMode): void {
	const { commandOpen, commandMode } = uiStore.getState();
	if (commandOpen && commandMode === mode) {
		uiStore.setState({ commandOpen: false });
		return;
	}
	uiStore.setState({ commandMode: mode, commandOpen: true });
}

export function setSettingsOpenState(open: boolean): void {
	uiStore.setState({ settingsOpen: open });
}

/** Retain the last intentionally hovered Library row for Paper Info. */
export function setHoveredPaperPath(path: string | null): void {
	if (uiStore.getState().hoveredPaperPath === path) return;
	uiStore.setState({ hoveredPaperPath: path });
}

export function setSkillImportDraft(draft: SkillDiscovery[] | null): void {
	uiStore.setState({ skillImportDraft: draft });
}

export function addPaperSearchDraft(groups: PaperSearchDraftGroup[]): void {
	if (groups.length === 0) return;
	uiStore.setState((s) => ({
		paperSearchDraft: [...(s.paperSearchDraft ?? []), ...groups],
	}));
}

/**
 * Replace a pending title-search placeholder with real candidates, or drop it
 * when the Host path did not yield a picker (identifier hit / no results /
 * error). No-op if the user already cancelled (pending row gone).
 */
export function settlePaperSearchDraft(
	query: string,
	group: PaperSearchDraftGroup | null,
): void {
	uiStore.setState((s) => {
		const list = [...(s.paperSearchDraft ?? [])];
		const idx = list.findIndex((g) => g.pending && g.query === query);
		if (idx < 0) return s;
		if (group && group.candidates.length > 0) {
			list[idx] = { ...group, pending: false };
		} else {
			list.splice(idx, 1);
		}
		return { paperSearchDraft: list.length > 0 ? list : null };
	});
}

/** Drop the group the user just resolved; null once the queue drains. */
export function shiftPaperSearchDraft(): void {
	uiStore.setState((s) => {
		const rest = (s.paperSearchDraft ?? []).slice(1);
		return { paperSearchDraft: rest.length > 0 ? rest : null };
	});
}

export function clearPaperSearchDraft(): void {
	uiStore.setState({ paperSearchDraft: null });
}

/**
 * Imperative layout controller registered by the App shell (panel refs and
 * panel resize lives in the React layer; plain actions call through here).
 */
export type LayoutController = {
	setLeftCollapsed: (collapsed: boolean, animate?: boolean) => void;
	setRightCollapsed: (collapsed: boolean, animate?: boolean) => void;
	resetRailWidth: (side: "left" | "right") => void;
	applyLayoutMode: (mode: Exclude<LayoutMode, "custom">) => void;
	/** Fullscreen plus hidden chrome. A second call restores the snapshot. */
	toggleImmersiveReading: () => void;
	/** Expand the left rail and move focus into it. */
	focusSidebar: () => void;
	focusEditorPane: () => void;
	focusNotesEditor: () => void;
};

let layoutController: LayoutController | null = null;

export function registerLayoutController(next: LayoutController | null): void {
	layoutController = next;
}

export function layout(): LayoutController | null {
	return layoutController;
}

export function toggleSidebar(): void {
	const { immersiveReading, sidebarCollapsed, agentWindowOpen } =
		uiStore.getState();
	if (immersiveReading) return;
	layout()?.setLeftCollapsed(!sidebarCollapsed, agentWindowOpen);
}

export function setFeaturePoppedOut(
	view: FeatureViewType,
	poppedOut: boolean,
): void {
	uiStore.setState((s) => ({
		featurePoppedOut: {
			...s.featurePoppedOut,
			[view]: poppedOut,
		},
	}));
}

/**
 * Close dialogs and drop one-shot requests that reference the vault being
 * closed. Deliberately narrow: user chrome (rail state), live window truth
 * (`agentPanelMounted`, `featurePoppedOut`, `settingsOpen`) and the monotonic
 * `lookupOpenSignal` all outlive a vault switch.
 *
 * `keepAgentWindow` is for a switch made from inside the Agent window, where
 * the window stays open with a fresh greeting instead of falling back to the
 * reading workspace (see `rebaseAgentWindowForVaultSwitch`).
 */
export function clearUiVaultState(opts?: { keepAgentWindow?: boolean }): void {
	if (!opts?.keepAgentWindow) setAgentWindowOpen(false);
	uiStore.setState({
		skillImportDraft: null,
		paperSearchDraft: null,
		hoveredPaperPath: null,
		zoteroOpen: false,
		zoteroParentDir: null,
		alphaxivOpen: false,
		alphaxivParentDir: null,
		zoteroSyncOpen: false,
		commandOpen: false,
	});
}
