export type DisposableScope = ReturnType<typeof createDisposableScope>;

/**
 * Derive an AbortController that aborts whenever any parent signal aborts,
 * without relying on `AbortSignal.any` (absent in older WebKit builds).
 * Call `dispose()` when the child work finishes to detach parent listeners.
 */
export function createLinkedAbortController(
	...parents: readonly (AbortSignal | undefined)[]
): { controller: AbortController; signal: AbortSignal; dispose: () => void } {
	const controller = new AbortController();
	const detach: Array<() => void> = [];
	const dispose = () => {
		for (const off of detach) off();
		detach.length = 0;
	};
	const onAbort = () => {
		if (!controller.signal.aborted) controller.abort();
		dispose();
	};
	for (const parent of parents) {
		if (!parent) continue;
		if (parent.aborted) {
			controller.abort(parent.reason);
			dispose();
			return { controller, signal: controller.signal, dispose };
		}
		parent.addEventListener("abort", onAbort, { once: true });
		detach.push(() => parent.removeEventListener("abort", onAbort));
	}
	return { controller, signal: controller.signal, dispose };
}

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
