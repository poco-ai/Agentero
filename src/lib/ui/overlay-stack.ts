/**
 * App-level modal / sheet stack (Zustand vanilla).
 *
 * Popovers and tooltips stay local; full-screen sheets and Dialogs register
 * here so Esc / ⌘W and toggle shortcuts share one close path.
 *
 * Lives in `src/lib/ui/` (Tier 2 leaf) so `src/lib/keyboard/` can query modal
 * ownership without reaching upward into `src/lib/shell/`.
 */

import { createStore } from "zustand/vanilla";

/**
 * Optional layer order for {@link OverlayHandle.priority}.
 * Higher values dismiss first; ties follow LIFO push order.
 * Desktop overlays default to `overlay` (0).
 */
export const OVERLAY_PRIORITY = {
	rootState: -30,
	tab: -20,
	page: -10,
	subpage: -8,
	control: -5,
	overlay: 0,
} as const;

/**
 * Return `false` from a close handler to keep the entry on the stack
 * (e.g. blocked by a busy guard, or stepped back within an open drawer).
 */
// biome-ignore lint/suspicious/noConfusingVoidType: lets void and guarding callbacks share one handler type.
export type OverlayCloseHandler = () => boolean | void;

export type OverlayHandle = {
	/** Stable id (e.g. "settings", "shortcuts"). Re-push moves to top of its band. */
	id: string;
	/**
	 * Dismiss this overlay (idempotent).
	 * Return `false` to keep the entry on the stack (e.g. dismissal blocked by
	 * a busy guard, or an internal sub-view stepped back while staying open).
	 */
	close: OverlayCloseHandler;
	/**
	 * When true, this overlay blocks global shortcuts that declare
	 * `whenSettingsClosed: true`. Docked surfaces (e.g. Agent ask-user form)
	 * should be non-modal so they do not steal shortcut focus.
	 */
	modal?: boolean;
	/** Coarse stack band; defaults to `OVERLAY_PRIORITY.overlay` (0). */
	priority?: number;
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
	const priority = handle.priority ?? OVERLAY_PRIORITY.overlay;
	const normalized: OverlayHandle = {
		...handle,
		modal: handle.modal !== false,
		priority,
	};
	overlayStackStore.setState((state) => {
		const rest = state.stack.filter((h) => h.id !== normalized.id);
		const insertAt = rest.findIndex(
			(h) => (h.priority ?? OVERLAY_PRIORITY.overlay) > priority,
		);
		const stack =
			insertAt === -1
				? [...rest, normalized]
				: [...rest.slice(0, insertAt), normalized, ...rest.slice(insertAt)];
		return { stack };
	});
	return () => {
		const { stack } = overlayStackStore.getState();
		if (!stack.some((h) => h.id === normalized.id)) return;
		overlayStackStore.setState({
			stack: stack.filter((h) => h.id !== normalized.id),
		});
	};
}

/**
 * Close the topmost overlay. Returns true when a top overlay handled or blocked
 * the request (false only when the stack is empty).
 */
export function closeTopOverlay(): boolean {
	const { stack } = overlayStackStore.getState();
	const top = stack.at(-1);
	if (!top) return false;
	if (top.close() === false) return true;
	overlayStackStore.setState((state) => {
		if (!state.stack.includes(top)) return state;
		return { stack: state.stack.filter((h) => h !== top) };
	});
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
