/**
 * Stable find-bar action callbacks shared by source and translation PDF panes.
 *
 * `usePdfFind` returns fresh `findNext` / `findPrev` / `closeFind` closures per
 * render; wrapping them keeps `PdfFindBar` identities stable without duplicating
 * ref-forwarding boilerplate across both viewers.
 */

import { useCallback, useLayoutEffect, useRef } from "react";

export function useStableFindHandlers(options: {
	findNext: () => void;
	findPrev: () => void;
	closeFind: () => void;
	/** Optional override for stepping when an alternate surface handles find. */
	onFindStep?: (delta: 1 | -1) => boolean;
}): {
	handleFindNext: () => void;
	handleFindPrev: () => void;
	handleCloseFind: () => void;
} {
	const ref = useRef(options);
	useLayoutEffect(() => {
		ref.current = options;
	});

	const handleFindNext = useCallback(() => {
		if (ref.current.onFindStep?.(1)) return;
		ref.current.findNext();
	}, []);
	const handleFindPrev = useCallback(() => {
		if (ref.current.onFindStep?.(-1)) return;
		ref.current.findPrev();
	}, []);
	const handleCloseFind = useCallback(() => {
		ref.current.closeFind();
	}, []);

	return { handleFindNext, handleFindPrev, handleCloseFind };
}
