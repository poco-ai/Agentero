import { useCallback, useEffect, useRef } from "react";
import {
	TRANSLATED_LINK_HOVER_GAP_MS,
	type TranslatedLinkPoint,
	translatedLinkIdentity,
} from "@/lib/pdf/layout/translated-link-gesture";
import type { PreservedLinkAssignment } from "@/lib/pdf/layout/translated-links";
import { linkPreviewDragActive } from "@/lib/pdf/link-preview-drag";

/**
 * Pointer movement inside one link (another glyph, or the next wrapped line)
 * keeps the dwell that is already running. A different link starts its own.
 */
export function useCoalescedTranslatedLinkHover(
	onHoverLink:
		| ((
				assignment: PreservedLinkAssignment | null,
				point: TranslatedLinkPoint | null,
		  ) => void)
		| undefined,
): {
	enter: (
		assignment: PreservedLinkAssignment,
		point: TranslatedLinkPoint,
	) => void;
	leave: () => void;
} {
	const onHoverRef = useRef(onHoverLink);
	onHoverRef.current = onHoverLink;
	const current = useRef<string | null>(null);
	const clearTimer = useRef<number | null>(null);
	const cancelClear = useCallback(() => {
		if (clearTimer.current == null) return;
		window.clearTimeout(clearTimer.current);
		clearTimer.current = null;
	}, []);
	useEffect(
		() => () => {
			if (clearTimer.current != null) window.clearTimeout(clearTimer.current);
		},
		[],
	);
	const enter = useCallback(
		(assignment: PreservedLinkAssignment, point: TranslatedLinkPoint) => {
			cancelClear();
			const id = translatedLinkIdentity(assignment);
			if (current.current === id) return;
			if (current.current) onHoverRef.current?.(null, null);
			current.current = id;
			onHoverRef.current?.(assignment, point);
		},
		[cancelClear],
	);
	const leave = useCallback(() => {
		if (linkPreviewDragActive()) {
			current.current = null;
			return;
		}
		cancelClear();
		clearTimer.current = window.setTimeout(() => {
			clearTimer.current = null;
			if (current.current == null) return;
			current.current = null;
			onHoverRef.current?.(null, null);
		}, TRANSLATED_LINK_HOVER_GAP_MS);
	}, [cancelClear]);
	return { enter, leave };
}
