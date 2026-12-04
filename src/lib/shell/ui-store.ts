/**
 * App shell UI state (zustand vanilla): side rails, palette and
 * dialog visibility, and one-shot open signals. Signal bumps only re-render
 * their subscribers instead of the whole App.
 */

import { createStore } from "zustand/vanilla";
import type { PaperSearchGroup, SkillDiscovery } from "@/lib/paper/lookup";
import type { PaletteMode } from "@/lib/shell/commands/types";
import {
	getShellLayoutPrefs,
	saveCustomRails,
	saveLastMode,
	saveLastPreset,
} from "@/lib/shell/layout-persist";
import {
	type LayoutPresetMode,
	layoutModeRightCollapsed,
} from "@/lib/shell/layout-presets";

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
	/**
	 * Preset whose width slot a manual drag commits into. Sticky: dragging
	 * inside a preset still updates that preset's remembered widths even
	 * though `layoutMode` itself flips to "custom".
	 */
	lastAppliedPreset: LayoutPresetMode | null;
	rightSidebarOpen: boolean;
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

export const uiStore = createStore<UiStore>(() => ({
	sidebarCollapsed: false,
	layoutMode: "custom",
	immersiveReading: false,
	lastAppliedPreset: null,
	rightSidebarOpen: false,
	agentWindowOpen: false,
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

let sidebarBeforeAgentWindow: boolean | undefined;
/** Right rail state the reading workspace comes back to after the Agent window. */
let rightSidebarBeforeAgentWindow: boolean | undefined;
/** The user opened or closed the right rail inside the Agent window: keep it. */
let rightRailChangedInAgentWindow = false;

/**
 * Right rail state the reading workspace owns. The Agent window collapses the
 * rail to give the conversation the whole window, and that temporary state must
 * not overwrite the arrangement saved for reading.
 */
export function readingRightSidebarOpen(): boolean {
	return rightSidebarBeforeAgentWindow ?? uiStore.getState().rightSidebarOpen;
}

export function setSidebarCollapsedState(collapsed: boolean): void {
	const state = uiStore.getState();
	uiStore.setState({ sidebarCollapsed: collapsed });
	// Persist the left sidebar's state unless temporarily collapsed by Reading mode.
	if (
		state.sidebarCollapsed !== collapsed &&
		state.layoutMode !== "reading" &&
		!state.immersiveReading &&
		!state.agentWindowOpen
	) {
		saveCustomRails({
			leftCollapsed: collapsed,
			rightOpen: readingRightSidebarOpen(),
		});
	}
}

export function setLayoutMode(layoutMode: LayoutMode): void {
	// Called from every resize commit; only persist real transitions.
	if (uiStore.getState().layoutMode === layoutMode) return;
	uiStore.setState({ layoutMode });
	saveLastMode(layoutMode);
	if (layoutMode === "custom") {
		const state = uiStore.getState();
		if (state.lastAppliedPreset) saveLastPreset(state.lastAppliedPreset);
		saveCustomRails({
			leftCollapsed: sidebarBeforeAgentWindow ?? state.sidebarCollapsed,
			rightOpen: readingRightSidebarOpen(),
		});
	}
}

export function setLastAppliedPreset(mode: LayoutPresetMode): void {
	uiStore.setState({ lastAppliedPreset: mode });
	saveLastPreset(mode);
}

export function setRightSidebarOpenState(open: boolean): void {
	const state = uiStore.getState();
	const prev = state.rightSidebarOpen;
	// Opening a citation or closing the rail inside the Agent window changes what
	// reading should come back to, so track it as the reading arrangement.
	if (state.agentWindowOpen && !state.immersiveReading) {
		rightRailChangedInAgentWindow = true;
		rightSidebarBeforeAgentWindow = open;
	}
	uiStore.setState({ rightSidebarOpen: open });
	// Inside the Agent window the rail is temporary chrome: turning it on or off
	// there must not rewrite the reading arrangement.
	if (
		prev !== open &&
		!state.agentWindowOpen &&
		state.layoutMode === "custom" &&
		!state.immersiveReading
	) {
		saveCustomRails({
			leftCollapsed: sidebarBeforeAgentWindow ?? state.sidebarCollapsed,
			rightOpen: open,
		});
	}
}

/**
 * Boot seed (desktop main window only, before first paint): restore the
 * persisted layout mode and rail flags so panels mount at the remembered
 * arrangement. Rail widths are seeded separately in `useShellLayout` from the
 * same prefs. Uses raw setState — going through `setLayoutMode` would write
 * the just-loaded value straight back to storage.
 */
export function initShellLayoutFromPrefs(): void {
	const prefs = getShellLayoutPrefs();
	if (prefs.lastMode !== "custom") {
		const mode = prefs.lastMode;
		// Reading is a transient maximize over the previous preset; it has no
		// width slot of its own (#764).
		const previousPreset =
			prefs.lastPreset && prefs.lastPreset !== "reading"
				? prefs.lastPreset
				: null;
		uiStore.setState({
			layoutMode: mode,
			lastAppliedPreset: mode === "reading" ? previousPreset : mode,
			sidebarCollapsed:
				mode === "reading" ? true : (prefs.customRails?.leftCollapsed ?? false),
			rightSidebarOpen: !layoutModeRightCollapsed(mode),
		});
		return;
	}
	uiStore.setState({
		layoutMode: "custom",
		lastAppliedPreset: prefs.lastPreset ?? null,
		sidebarCollapsed: prefs.customRails?.leftCollapsed ?? false,
		rightSidebarOpen: prefs.customRails?.rightOpen ?? false,
	});
}

export function setAgentWindowOpen(open: boolean): void {
	const state = uiStore.getState();
	if (state.agentWindowOpen === open) return;
	const controller = layout();
	// The left rail lists the Agent's conversations, so entering opens it by
	// default and leaving puts the reading arrangement back.
	const leftCollapsed = open
		? false
		: (sidebarBeforeAgentWindow ?? state.sidebarCollapsed);
	// Entering still hides the right rail so the conversation owns the window;
	// leaving restores it unless the user rearranged it while inside.
	const restoreRight =
		open || rightRailChangedInAgentWindow
			? undefined
			: rightSidebarBeforeAgentWindow;
	sidebarBeforeAgentWindow = open ? state.sidebarCollapsed : undefined;
	uiStore.setState({ agentWindowOpen: open });
	if (!controller) {
		uiStore.setState({ sidebarCollapsed: leftCollapsed });
		rightSidebarBeforeAgentWindow = undefined;
		rightRailChangedInAgentWindow = false;
		return;
	}
	// Restore the left rail first: its persist step also records the right rail,
	// and the right rail is put back right below.
	controller.setLeftCollapsed(leftCollapsed);
	if (open) {
		controller.setRightCollapsed(true);
		// The collapse reports through setRightSidebarOpenState as an Agent
		// window change; the reading workspace keeps the arrangement it had.
		rightSidebarBeforeAgentWindow = state.rightSidebarOpen;
		rightRailChangedInAgentWindow = false;
		return;
	}
	// The right-rail setter skips persistence inside the Agent window; record
	// the arrangement the user left it in now that the window is closing.
	const rightRailChanged = rightRailChangedInAgentWindow;
	if (
		rightRailChanged &&
		state.layoutMode === "custom" &&
		!state.immersiveReading
	) {
		saveCustomRails({
			leftCollapsed,
			rightOpen: readingRightSidebarOpen(),
		});
	}
	rightRailChangedInAgentWindow = false;
	rightSidebarBeforeAgentWindow = undefined;
	if (restoreRight !== undefined) controller.setRightCollapsed(!restoreRight);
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
