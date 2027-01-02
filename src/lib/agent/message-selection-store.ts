/**
 * Lightweight multi-message selection store for batch copy & save-to-note.
 *
 * Each transcript row subscribes narrowly to `state.active` and
 * `state.selectedIds.has(lineId)` so toggling selection never re-renders the
 * whole transcript.
 */

import { createStore } from "zustand/vanilla";

export type MessageSelectionState = {
	/** Scope key (sessionId or scopeId) currently in selection mode, or null. */
	scopeKey: string | null;
	selectedIds: Set<string>;
	enter: (scopeKey: string, initialId?: string) => void;
	toggle: (scopeKey: string, id: string) => void;
	selectAll: (scopeKey: string, ids: string[]) => void;
	clear: () => void;
};

export const messageSelectionStore = createStore<MessageSelectionState>(
	(set) => ({
		scopeKey: null,
		selectedIds: new Set(),

		enter: (scopeKey, initialId) =>
			set({
				scopeKey,
				selectedIds: initialId ? new Set([initialId]) : new Set(),
			}),

		toggle: (scopeKey, id) =>
			set((state) => {
				if (state.scopeKey !== scopeKey) {
					return { scopeKey, selectedIds: new Set([id]) };
				}
				const next = new Set(state.selectedIds);
				if (next.has(id)) next.delete(id);
				else next.add(id);
				return { selectedIds: next };
			}),

		selectAll: (scopeKey, ids) =>
			set({
				scopeKey,
				selectedIds: new Set(ids),
			}),

		clear: () => set({ scopeKey: null, selectedIds: new Set() }),
	}),
);

/** Drop multi-message selection state on vault switch. */
export function clearMessageSelectionVaultState(): void {
	messageSelectionStore.getState().clear();
}
