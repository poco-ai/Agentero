import { type RefObject, useEffect, useRef } from "react";
import { useSettings } from "@/hooks/use-app-stores";
import { PdfKeySequence } from "@/lib/keyboard/pdf-key-sequence";
import { ownsPdfKeyboard } from "@/lib/pdf/keyboard-ownership";
import { loadSettings } from "@/lib/settings";
import { matchesAriaShortcut } from "@/lib/shell/shortcuts";

export type PdfVimKeyOptions = {
	documentId: string;
	active: boolean;
	hostRef: RefObject<HTMLDivElement | null>;
	totalPages?: number;
	onFindNext?: () => void;
	onFindPrev?: () => void;
};

type PdfKeyNavigation = {
	height: number;
	goToPage(pageNumber: number): void;
	stepPage(direction: number): void;
	scrollBy(left: number, top: number): void;
};
/** Local, opt-in Vim navigation for either PDF engine. */
export function usePdfVimKeys(
	options: PdfVimKeyOptions & { navigation(): PdfKeyNavigation | null },
) {
	const { documentId, hostRef, totalPages = 0 } = options;
	const latest = useRef(options);
	latest.current = options;
	const strategy = useSettings((s) => s.pdfScrollStrategy);
	const strategyRef = useRef(strategy);
	strategyRef.current = strategy;
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new document must clear a partial page sequence
	useEffect(() => {
		const sequence = new PdfKeySequence();
		const clearPrefix = () => sequence.reset();
		const onKeyDown = (event: KeyboardEvent) => {
			// Selection actions win even when this capture listener was mounted first.
			const selectionAction =
				!event.shiftKey &&
				Array.from(
					document.querySelectorAll<HTMLButtonElement>(
						"[data-selection-menu] button[aria-keyshortcuts]:not(:disabled)",
					),
				).some((button) =>
					matchesAriaShortcut(
						button.getAttribute("aria-keyshortcuts"),
						event.key,
					),
				);
			// Read the module cache so a settings window toggle applies even
			// before this component re-renders.
			const { pdfVimKeys, vimMode } = loadSettings();
			if (
				!pdfVimKeys ||
				!vimMode ||
				selectionAction ||
				event.defaultPrevented ||
				event.altKey ||
				event.ctrlKey ||
				event.metaKey ||
				event.isComposing ||
				!ownsPdfKeyboard({
					target: event.target,
					host: hostRef.current,
					active: latest.current.active,
				})
			) {
				clearPrefix();
				return;
			}
			const scope = latest.current.navigation();
			if (!scope) return;
			const key = event.key;
			if (event.repeat && (key === "g" || key === "G" || /^\d$/.test(key)))
				return;
			const parsed = sequence.feed(key, Date.now());
			if (parsed.consumed) {
				event.preventDefault();
				if (parsed.page === undefined) return;

				const total = totalPages || 1;
				scope.goToPage(
					Math.max(
						1,
						Math.min(parsed.page === "last" ? total : parsed.page, total),
					),
				);
				return;
			}
			if (key === "n") {
				event.preventDefault();
				latest.current.onFindNext?.();
				return;
			}
			if (key === "N") {
				event.preventDefault();
				latest.current.onFindPrev?.();
				return;
			}
			if (key === "J" || key === "K") {
				event.preventDefault();
				scope.stepPage(key === "J" ? 1 : -1);
				return;
			}
			const half = Math.max(1, scope.height / 2);
			if (key === "j" || key === "k" || key === "d" || key === "u") {
				event.preventDefault();
				const distance = key === "d" || key === "u" ? half : 72;
				scope.scrollBy(0, key === "j" || key === "d" ? distance : -distance);
				return;
			}
			if (key === "h" || key === "l") {
				event.preventDefault();
				if (strategyRef.current === "paginated")
					scope.stepPage(key === "l" ? 1 : -1);
				else {
					scope.scrollBy(key === "l" ? 72 : -72, 0);
				}
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("blur", clearPrefix);
		window.addEventListener("focusin", clearPrefix);
		window.addEventListener("pointerdown", clearPrefix);
		return () => {
			window.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("blur", clearPrefix);
			window.removeEventListener("focusin", clearPrefix);
			window.removeEventListener("pointerdown", clearPrefix);
			clearPrefix();
		};
	}, [documentId, hostRef, totalPages]);
}
