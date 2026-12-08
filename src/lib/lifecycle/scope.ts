/** A lifetime local to one WebView. Disposing also invalidates callbacks from
 * IPC that cannot be cancelled while in flight. */
export function createDisposableScope() {
	const controller = new AbortController();
	const { signal } = controller;
	const cleanups = new Set<() => void>();
	return {
		signal,
		isActive: () => !signal.aborted,
		onDispose(cleanup: () => void) {
			if (signal.aborted) cleanup();
			else cleanups.add(cleanup);
			return () => {
				cleanups.delete(cleanup);
			};
		},
		dispose() {
			if (signal.aborted) return;
			controller.abort();
			for (const cleanup of [...cleanups].reverse()) {
				try {
					cleanup();
				} catch (error) {
					console.error("Scope cleanup failed", error);
				}
			}
			cleanups.clear();
		},
	};
}
