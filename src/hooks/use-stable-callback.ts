import { useCallback, useRef } from "react";

/**
 * Callback with a constant identity that always runs the latest `fn`. For
 * handlers that read per-render values (e.g. the draft text) but are passed to
 * memoized children.
 */
export function useStableCallback<Args extends unknown[], Result>(
	fn: (...args: Args) => Result,
): (...args: Args) => Result {
	const latest = useRef(fn);
	latest.current = fn;
	return useCallback((...args: Args) => latest.current(...args), []);
}
