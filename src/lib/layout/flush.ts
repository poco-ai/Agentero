/**
 * Central flush registry for debounced layout writers (DockWorkspace, TreeExpansion,
 * SidebarDock). Runs synchronously on `pagehide`, `visibilitychange(hidden)`, and
 * before switching vaults.
 */

const flushHandlers = new Set<() => void>();
let listenersInstalled = false;

export function registerLayoutFlush(handler: () => void): () => void {
	flushHandlers.add(handler);
	return () => {
		flushHandlers.delete(handler);
	};
}

export function flushPendingLayouts(): void {
	for (const handler of [...flushHandlers]) {
		try {
			handler();
		} catch {
			// Best-effort flush; never throw during pagehide or vault switch.
		}
	}
}

export function installLayoutFlushListeners(): () => void {
	if (
		listenersInstalled ||
		typeof window === "undefined" ||
		typeof document === "undefined"
	) {
		return () => {};
	}
	listenersInstalled = true;
	const onPageHide = () => flushPendingLayouts();
	const onVisibilityChange = () => {
		if (document.visibilityState === "hidden") flushPendingLayouts();
	};
	window.addEventListener("pagehide", onPageHide);
	document.addEventListener("visibilitychange", onVisibilityChange);
	return () => {
		listenersInstalled = false;
		window.removeEventListener("pagehide", onPageHide);
		document.removeEventListener("visibilitychange", onVisibilityChange);
	};
}
