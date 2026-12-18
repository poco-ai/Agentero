/**
 * App-level modal / sheet stack (Zustand vanilla).
 *
 * Popovers and tooltips stay local; full-screen sheets and Dialogs register
 * here so Esc / ⌘W and toggle shortcuts share one close path.
 */

import { createStore } from "zustand/vanilla";

export type OverlayHandle = {
	/** Stable id (e.g. "settings", "shortcuts"). Re-push moves to top. */
	id: string;
	/** Dismiss this overlay (idempotent). */
	close: () => void;
	/**
	 * When true, this overlay blocks global shortcuts that declare
	 * `whenSettingsClosed: true`. Docked surfaces (e.g. Agent ask-user form)
	 * should be non-modal so they do not steal shortcut focus.
	 */
	modal?: boolean;
};

type OverlayStackState = {
	stack: readonly OverlayHandle[];
};

export const overlayStackStore = createStore<OverlayStackState>(() => ({
	stack: [],
}));

/** Subscribe to stack changes (React `useSyncExternalStore`). */
export function subscribeOverlayStack(onStoreChange: () => void): () => void {
	return overlayStackStore.subscribe(onStoreChange);
}

export function getOverlayStackSnapshot(): readonly OverlayHandle[] {
	return overlayStackStore.getState().stack;
}

export function isAnyOverlayOpen(): boolean {
	return overlayStackStore.getState().stack.length > 0;
}

/** True when at least one registered overlay is modal (blocks global shortcuts). */
export function isAnyModalOverlayOpen(): boolean {
	return overlayStackStore.getState().stack.some((h) => h.modal !== false);
}

/**
 * Register an open overlay at the top of the stack.
 * Call the returned disposer when the overlay closes or the owner unmounts.
 */
export function pushOverlay(handle: OverlayHandle): () => void {
	const normalized: OverlayHandle = {
		...handle,
		modal: handle.modal !== false,
	};
	overlayStackStore.setState((state) => ({
		stack: [...state.stack.filter((h) => h.id !== normalized.id), normalized],
	}));
	return () => {
		const { stack } = overlayStackStore.getState();
		if (!stack.some((h) => h.id === normalized.id)) return;
		overlayStackStore.setState({
			stack: stack.filter((h) => h.id !== normalized.id),
		});
	};
}

/** Close the topmost overlay. Returns true if something was closed. */
export function closeTopOverlay(): boolean {
	const { stack } = overlayStackStore.getState();
	const top = stack.at(-1);
	if (!top) return false;
	overlayStackStore.setState({ stack: stack.slice(0, -1) });
	// Owner's open→false effect will also dispose; dispose is idempotent.
	top.close();
	return true;
}

/** Close a specific overlay by id if present. */
export function closeOverlayById(id: string): boolean {
	const { stack } = overlayStackStore.getState();
	const entry = stack.find((h) => h.id === id);
	if (!entry) return false;
	overlayStackStore.setState({ stack: stack.filter((h) => h.id !== id) });
	entry.close();
	return true;
}
