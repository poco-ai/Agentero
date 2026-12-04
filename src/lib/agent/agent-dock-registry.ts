/**
 * Imperative bridge for the Agent workspace Dockview. App shortcuts
 * (close / cycle / focus) resolve to this handle while Agent mode is active,
 * mirroring the document dock handle.
 */

export type AgentDockHandle = {
	/** Close the active conversation tab; false when the dock has no panel. */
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
