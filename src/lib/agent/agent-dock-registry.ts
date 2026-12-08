/**
 * Imperative bridge for the Agent workspace Dockview. App shortcuts
 * (close / cycle / focus) resolve to this handle while Agent mode is active,
 * mirroring the document dock handle. The conversation rail also uses it to
 * open a pinned surface as a tab in the same dock.
 */

export type AgentDockHandle = {
	/**
	 * Focus the pinned surface tab for this virtual path, adding it beside the
	 * active conversation when it is not open yet. The conversation keeps
	 * running — this never leaves Agent mode.
	 */
	openSurface: (path: string) => void;
	/**
	 * Bring one conversation's tab to the front. The rail calls this because
	 * selecting the slot that is already active changes nothing in its store,
	 * so it cannot rely on the store → dock sync alone (a surface tab may own
	 * the front). No-op when the tab is not mounted yet.
	 */
	focusSlot: (slotId: string) => void;
	/** Close the active tab (conversation or surface); false when there is none. */
	closeActive: () => boolean;
	/**
	 * Split the active conversation's group and open a fresh conversation in
	 * the new pane (⌘D / ⇧⌘D). Sessions own per-slot state, so a split starts a
	 * new slot instead of mounting the same conversation twice.
	 */
	splitActive: (direction: "right" | "below") => void;
	cycleActive: (delta: 1 | -1) => void;
	cycleGroupTab: (delta: 1 | -1) => void;
};

let handle: AgentDockHandle | null = null;

export function registerAgentDock(next: AgentDockHandle | null): void {
	handle = next;
}

export function agentDock(): AgentDockHandle | null {
	return handle;
}
