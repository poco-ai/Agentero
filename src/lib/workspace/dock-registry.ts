/**
 * Imperative dockview handle registry. The DockWorkspace component registers
 * its handle here so plain action modules (openTab/closeTab/…) can place and
 * activate panels without threading a React ref through every call site.
 * Defines the shared contract aliased by `DockWorkspaceHandle` (lib must not
 * import components — see .dependency-cruiser.cjs).
 */

import type { PdfComparisonDirection } from "@/lib/workspace/pdf-comparison-layout";
import { setActiveTabId } from "@/lib/workspace/store";
import type {
	DocTab,
	OpenPlacement,
	ReadingColumns,
} from "@/lib/workspace/tabs";

export type DockHandle = {
	/**
	 * Add (or activate) a panel with optional split placement.
	 * `{ inactive: true }` inserts a missing panel without taking focus, and
	 * leaves an existing panel unfocused. The default still activates it.
	 */
	openPanel: (
		tab: DocTab,
		placement?: OpenPlacement,
		options?: { inactive?: boolean },
	) => void;
	/**
	 * Remove one panel. Sets the dock sync flag so `onDidRemovePanel` does not
	 * close the tab a second time.
	 */
	removePanel: (panelId: string) => void;
	/**
	 * Replace the grid with a saved snapshot, or clear it when the vault has
	 * no layout. Membership is reconciled against the current tab store.
	 */
	restoreLayout: (layout: unknown | null) => void;
	/** Current dock snapshot, used to flush a vault's layout before switching. */
	snapshotLayout: () => unknown | null;
	/** Add a panel as a right split and rebalance visible grid columns. */
	splitPanelRight: (tab: DocTab, referencePanelId: string | null) => void;
	/** Settled width of the group holding `panelId`. */
	panelColumnWidth: (panelId: string) => number | null;
	/** Replace a panel id after a filesystem move while preserving its group. */
	remapPanel: (previousPanelId: string, tab: DocTab) => void;
	/** Cycle active panel by dockview `api.panels` order (wraps). */
	cycleActive: (delta: number) => void;
	/** Cycle tabs inside the active dock group only (wraps). */
	cycleGroupTab: (delta: number) => void;
	/** Number of tabs in the active dock group (0 when the dock is empty). */
	activeGroupPanelCount: () => number;
	/** Active panel id of every visible dock group (one per column). */
	visiblePanelIds: () => string[];
	/**
	 * Activate an existing panel by id. `skipSetGroupActive` leaves the group
	 * focus alone; `skipIfSameGroupAs` avoids replacing another panel in that group.
	 */
	activatePanel: (
		panelId: string,
		options?: { skipSetGroupActive?: boolean; skipIfSameGroupAs?: string },
	) => void;
	/**
	 * True when `activatePanel` can actually bring the panel to a visible
	 * group (i.e. the panel is registered in this dock, not in a split
	 * pane / popout window this handle cannot see).
	 */
	canActivatePanel: (panelId: string) => boolean;
	/** Maximize the active group (other splits hidden, layout preserved). */
	maximizeActivePanel: (panelId?: string) => boolean;
	/** Restore the grid behind any maximized group. */
	exitMaximizedPanel: () => void;
	/** Capture the current grid sizes for a temporary fullscreen round-trip. */
	captureGroupSizes: () => { restore: () => void; dispose: () => void };
	/** True while a dock group is maximized. */
	isMaximizedPanel: () => boolean;
	/** Remember / restore the shared two-column PDF / Notes proportion. */
	rememberNotesSplitWidth: (paperId: string, notesId: string) => void;
	restoreNotesSplitWidth: (paperId: string, notesId: string) => void;
	/**
	 * Panel already filling the comparison column/row beside `sourcePanelId`
	 * (another paper's translation), or null when none matches.
	 */
	translationCompanionAnchor: (
		sourcePanelId: string,
		direction: PdfComparisonDirection,
	) => string | null;
	/**
	 * Anchors of the standard two-column reading layout, or null when the dock
	 * is not exactly two side-by-side columns.
	 */
	readingColumns: () => ReadingColumns | null;
};

let handle: DockHandle | null = null;

export function registerDockHandle(next: DockHandle | null): void {
	handle = next;
}

export function dockHandle(): DockHandle | null {
	return handle;
}

/**
 * Remember focus only until Dockview is mounted. After registration, activation
 * goes through the handle and `handleActivePanelChange` publishes the result.
 */
export function cacheActiveTabBeforeDock(panelId: string): void {
	if (handle) return;
	setActiveTabId(panelId);
}
