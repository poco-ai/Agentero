import { useCallback, useRef, useState } from "react";
import {
	IME_COMPOSITION_END_GRACE_MS,
	IME_CONFIRM_KEY_MAX_WAIT_MS,
	isImeKeyboardEvent,
} from "@/lib/platform/ime";

type KeyLike = Parameters<typeof isImeKeyboardEvent>[0] & { key: string };

/**
 * Guard Enter / other hotkeys while an IME is composing (CJK etc.).
 *
 * Covers the compositionend-before-keydown race with a short grace window,
 * and treats the first checked Enter after `compositionend` (before any keyup)
 * as the IME confirm key; see `src/lib/core/ime.ts`.
 */
export function useImeGuard() {
	const [isComposing, setIsComposing] = useState(false);
	const composingRef = useRef(false);
	const compositionEndAtRef = useRef(0);
	const awaitingConfirmKeyRef = useRef(false);

	const isBlockedByIme = useCallback((event: KeyLike) => {
		if (composingRef.current) {
			return true;
		}
		const sinceEnd = performance.now() - compositionEndAtRef.current;
		if (event.key === "Enter" && awaitingConfirmKeyRef.current) {
			awaitingConfirmKeyRef.current = false;
			if (sinceEnd < IME_CONFIRM_KEY_MAX_WAIT_MS) return true;
		}
		return isImeKeyboardEvent(event) || sinceEnd < IME_COMPOSITION_END_GRACE_MS;
	}, []);

	const onCompositionStart = useCallback(() => {
		composingRef.current = true;
		awaitingConfirmKeyRef.current = false;
		compositionEndAtRef.current = 0;
		setIsComposing(true);
	}, []);

	const onCompositionEnd = useCallback(() => {
		composingRef.current = false;
		awaitingConfirmKeyRef.current = true;
		compositionEndAtRef.current = performance.now();
		setIsComposing(false);
	}, []);

	const onKeyUp = useCallback(() => {
		awaitingConfirmKeyRef.current = false;
	}, []);

	return {
		isBlockedByIme,
		isComposing,
		compositionProps: {
			onCompositionStart,
			onCompositionEnd,
			onKeyUp,
		} as const,
	};
}
