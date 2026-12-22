import { type RefObject, useEffect } from "react";
import { anchorFromEmbedSelection } from "@/components/viewer/pdf/coords";
import {
	locatePages,
	type UsePdfTranslationSelectionOptions,
} from "@/components/viewer/pdf/hooks/use-pdf-translation-selection";
import {
	type ReaderAnchor,
	sentenceRanges,
	visibleText,
} from "@/lib/pdf/highlight/reader-anchors";
import {
	selectedRangeWithin,
	type TranslationSelection,
	translationSelectionFromHits,
} from "@/lib/pdf/layout/layout-sentence-selection";
import {
	mergeClientRectsIntoLines,
	sentenceIndexAtPoint,
} from "@/lib/pdf/layout/visible-selection-rects";

/**
 * Resolve the hovered/clicked sentence span inside the bilingual reader.
 * Bridges inter-line leading gaps and inter-sentence spaces so moving across
 * wrapped lines of a sentence never drops the highlight.
 */
function readerSentenceAtPoint(
	host: HTMLElement,
	target: Element,
	x: number,
	y: number,
): HTMLElement | null {
	const direct = target.closest<HTMLElement>("[data-reader-sentence]");
	if (direct && host.contains(direct)) return direct;
	const side = target.closest<HTMLElement>("[data-reader-side]");
	if (!side || !host.contains(side)) return null;
	const spans = Array.from(
		side.querySelectorAll<HTMLElement>("[data-reader-sentence]"),
	);
	if (!spans.length) return null;
	const entries = spans.map((span, index) => ({
		index,
		rects: mergeClientRectsIntoLines(Array.from(span.getClientRects())),
	}));
	const hit = sentenceIndexAtPoint(entries, x, y);
	return hit >= 0 ? (spans[hit] ?? null) : null;
}

export type ReaderSelectionOptions = Pick<
	UsePdfTranslationSelectionOptions,
	| "enabled"
	| "docId"
	| "docCapRef"
	| "engineRef"
	| "setSelectionMenu"
	| "closeSelectionMenu"
	| "itemsByPage"
> & {
	sentenceHover?: boolean;
};

// A DOM selection can start inside a KaTeX glyph. Select the whole formula
// and recover its exact OCR spelling for offsets, copying and saved quotes.
function readerRangeText(range: Range) {
	const fragment = range.cloneContents();
	for (const node of fragment.querySelectorAll<HTMLElement>(
		"[data-reader-math]",
	)) {
		node.replaceWith(node.dataset.readerMath ?? "");
	}
	return fragment.textContent ?? "";
}

function enclosingMath(node: Node) {
	const element = node instanceof Element ? node : node.parentElement;
	return element?.closest("[data-reader-math]");
}

function alignMathRange(part: Range) {
	const first = enclosingMath(part.startContainer);
	const last = enclosingMath(part.endContainer);
	// A range touching only the outside edge must not clone an empty
	// math wrapper: readerRangeText would restore its entire source.
	if (first) {
		if (
			part.startContainer === first &&
			part.startOffset === first.childNodes.length
		)
			part.setStartAfter(first);
		else part.setStartBefore(first);
	}
	if (last) {
		if (part.endContainer === last && part.endOffset === 0)
			part.setEndBefore(last);
		else part.setEndAfter(last);
	}
}

// Ctrl+F can run before the async selection menu is ready. Read the live
// selection in the same source coordinates as the reader's find query.
export function readerFindText(host: HTMLElement | null) {
	const selection = window.getSelection();
	if (!host || !selection?.rangeCount || selection.isCollapsed) return null;
	const range = selection.getRangeAt(0);
	const start = range.startContainer;
	const line = (
		start instanceof Element ? start : start.parentElement
	)?.closest("[data-reader-side]");
	if (
		!line ||
		!host.contains(line) ||
		!line.contains(range.endContainer) ||
		!line.querySelector("[data-reader-math]")
	)
		return null;
	const part = range.cloneRange();
	alignMathRange(part);
	return readerRangeText(part).trim() || null;
}

export function readerSelection(
	root: HTMLElement,
	range: Range,
	itemsByPage: ReaderSelectionOptions["itemsByPage"],
) {
	const picked: TranslationSelection = {
		pages: [],
		copyText: "",
		quote: "",
		paired: "",
		canLocate: true,
	};
	const anchors = new Map<number, ReaderAnchor[]>();
	const copies: string[] = [],
		quotes: string[] = [],
		translations: string[] = [];
	const scope = range.commonAncestorContainer;
	const start = scope instanceof Element ? scope : scope.parentElement;
	const container = start?.closest("[data-block]") ?? start ?? root;
	for (const line of container.querySelectorAll<HTMLElement>(
		"[data-reader-side]",
	)) {
		const part = selectedRangeWithin(range, line);
		if (!part) continue;
		const hasMath = line.querySelector("[data-reader-math]");
		if (hasMath) alignMathRange(part);
		const selected = hasMath ? readerRangeText(part) : part.toString();
		const quote = selected.trim();
		if (!quote) continue;
		const block = line.closest<HTMLElement>("[data-block]");
		if (!block) continue;
		const pageIndex =
			Number(
				line.closest<HTMLElement>("[data-reader-page]")?.dataset.readerPage,
			) - 1;
		const data = block.dataset;
		const id = data.block ?? "";
		const side =
			line.dataset.readerSide === "translation" ? "translation" : "source";
		const prefix = part.cloneRange();
		prefix.selectNodeContents(line);
		const text = hasMath ? readerRangeText(prefix) : (line.textContent ?? "");
		prefix.setEnd(part.startContainer, part.startOffset);
		const before = hasMath ? readerRangeText(prefix) : prefix.toString();
		const offset = before.length + selected.indexOf(quote);
		const end = offset + quote.length;
		copies.push(quote);
		let source = quote;
		if (side === "source") {
			const preceding = text.slice(0, offset).trim();
			picked.pages.push({
				pageIndex,
				bbox: {
					x: Number(data.x),
					y: Number(data.y),
					w: Number(data.w),
					h: Number(data.h),
				},
				blockText: text,
				locateText: quote,
				precedingParts: preceding ? [preceding] : [],
				wholeBlock: quote === text.trim(),
			});
		} else {
			const items = itemsByPage.get(pageIndex) ?? [];
			const item = items.find((i) => i.id === id);
			const ranges = sentenceRanges(text, item, side).filter(
				(s) => offset < s.end && end > s.start,
			);
			const whole = quote === text.trim();
			const hits = ranges.length
				? ranges.map((r) => ({
						itemId: id,
						sentenceIndex: r.index,
						wholeBlockSelected: whole,
					}))
				: whole
					? [{ itemId: id, sentenceIndex: null, wholeBlockSelected: true }]
					: [];
			const resolved = translationSelectionFromHits(hits, items, "", quote);
			if (
				!resolved?.canLocate ||
				(!whole &&
					(!ranges.length ||
						ranges[0].start > offset ||
						ranges[ranges.length - 1].end < end))
			) {
				picked.canLocate = false;
			} else {
				picked.pages.push(...resolved.pages);
				source = visibleText(resolved.quote);
			}
			translations.push(quote);
		}
		quotes.push(source);
		const entries = anchors.get(pageIndex) ?? [];
		entries.push({
			block: id,
			side,
			start: offset,
			quote,
			before: text.slice(Math.max(0, offset - 32), offset),
			after: text.slice(end, end + 32),
			source,
		});
		anchors.set(pageIndex, entries);
	}
	picked.copyText = copies.join("\n");
	picked.quote = [...new Set(quotes)].join(" ");
	picked.paired = translations.join("\n");
	return { picked, anchors };
}
export function useReaderSelection(
	root: RefObject<HTMLElement | null>,
	options: ReaderSelectionOptions,
) {
	const {
		enabled,
		docId,
		docCapRef,
		engineRef,
		itemsByPage,
		setSelectionMenu,
		closeSelectionMenu,
		sentenceHover = true,
	} = options;
	useEffect(() => {
		const host = root.current;
		if (!host || !enabled) return;
		let generation = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let dragging = false;
		let hoverNodes: HTMLElement[] = [];
		let hoverRaf = 0;
		let pendingMove: PointerEvent | null = null;
		const setHover = (next: HTMLElement[]) => {
			if (
				next.length === hoverNodes.length &&
				next.every((node, i) => node === hoverNodes[i])
			) {
				return;
			}
			for (const node of hoverNodes) node.removeAttribute("data-reader-hover");
			for (const node of next) node.setAttribute("data-reader-hover", "");
			hoverNodes = next;
		};
		const hasActiveSelection = () => {
			const sel = window.getSelection();
			return Boolean(
				sel &&
					!sel.isCollapsed &&
					sel.toString().trim() &&
					sel.anchorNode &&
					host.contains(sel.anchorNode),
			);
		};
		function changed() {
			const ticket = ++generation;
			clearTimeout(timer);
			const selection = window.getSelection();
			if (dragging || !host || !selection?.rangeCount || selection.isCollapsed)
				return;
			const range = selection.getRangeAt(0).cloneRange();
			if (!host.contains(range.commonAncestorContainer)) return;
			timer = setTimeout(async () => {
				const alive = () => ticket === generation && host.isConnected;
				const { picked, anchors } = readerSelection(host, range, itemsByPage);
				const page = anchors.keys().next().value;
				if (page == null || !picked.copyText) return;
				const result = await locatePages(
					engineRef.current,
					docCapRef.current,
					docId,
					picked,
					alive,
				);
				if (!alive() || !result) return;
				const pages = result.map((p) => ({
					...p,
					readerAnchors: anchors.get(p.pageIndex),
				}));
				const doc = docCapRef.current?.getDocument(docId);
				const anchor = anchorFromEmbedSelection(
					pages,
					picked.quote,
					(i) => doc?.pages[i]?.size ?? null,
					"selection",
					page,
				) ?? {
					page: page + 1,
					rects: [],
					quote: picked.quote,
					trigger: "selection" as const,
				};
				const box = range.getBoundingClientRect();
				if (!box.width) return;
				setSelectionMenu({
					anchor,
					pages,
					screen: {
						x: box.left + box.width / 2,
						y: box.top,
						top: box.top,
						bottom: box.bottom,
					},
					copyText: picked.copyText,
					fromTranslation: !!picked.paired,
					pairedTranslation: picked.paired || undefined,
				});
			}, 75);
		}
		const applyHover = () => {
			hoverRaf = 0;
			const event = pendingMove;
			pendingMove = null;
			if (
				!event ||
				!sentenceHover ||
				dragging ||
				event.buttons === 1 ||
				hasActiveSelection()
			) {
				setHover([]);
				return;
			}
			const target = event.target;
			if (
				!(target instanceof Element) ||
				target.closest("button, a, [data-selection-ui], [data-selection-menu]")
			) {
				setHover([]);
				return;
			}
			const sentence = readerSentenceAtPoint(
				host,
				target,
				event.clientX,
				event.clientY,
			);
			if (!sentence) {
				setHover([]);
				return;
			}
			const pair = sentence.dataset.readerPair;
			const block =
				pair != null ? sentence.closest<HTMLElement>("[data-block]") : null;
			const next =
				block && pair != null
					? Array.from(
							block.querySelectorAll<HTMLElement>(
								`[data-reader-pair="${CSS.escape(pair)}"]`,
							),
						)
					: [sentence];
			setHover(next);
		};
		const onMove = (event: PointerEvent) => {
			if (!sentenceHover) return;
			pendingMove = event;
			if (hoverRaf) return;
			hoverRaf = requestAnimationFrame(applyHover);
		};
		const onLeave = () => {
			if (hoverRaf) cancelAnimationFrame(hoverRaf);
			hoverRaf = 0;
			pendingMove = null;
			setHover([]);
		};
		const onDoubleClick = (event: MouseEvent) => {
			if (!sentenceHover) return;
			const target = event.target;
			if (
				!(target instanceof Element) ||
				target.closest("button, a, [data-selection-ui], [data-selection-menu]")
			) {
				return;
			}
			const sentence = readerSentenceAtPoint(
				host,
				target,
				event.clientX,
				event.clientY,
			);
			if (!sentence?.textContent?.trim()) {
				return;
			}
			const selection = window.getSelection();
			if (!selection) return;
			event.preventDefault();
			event.stopPropagation();
			const range = document.createRange();
			range.selectNodeContents(sentence);
			selection.removeAllRanges();
			selection.addRange(range);
			setHover([]);
			dragging = false;
			changed();
		};
		const begin = (event: PointerEvent) => {
			if (event.button !== 0) return;
			dragging = true;
			generation++;
			clearTimeout(timer);
			setHover([]);
		};
		const end = () => {
			if (dragging) {
				dragging = false;
				changed();
			}
		};
		const dismiss = () => {
			generation++;
			clearTimeout(timer);
			setHover([]);
			setSelectionMenu(null);
		};
		const onSelectionChange = () => {
			if (hasActiveSelection()) setHover([]);
			changed();
		};
		host.addEventListener("pointerdown", begin);
		host.addEventListener("pointermove", onMove, true);
		host.addEventListener("pointerleave", onLeave);
		host.addEventListener("dblclick", onDoubleClick, true);
		window.addEventListener("pointerup", end);
		window.addEventListener("pointercancel", end);
		host.addEventListener("scroll", dismiss);
		document.addEventListener("selectionchange", onSelectionChange);
		return () => {
			generation++;
			clearTimeout(timer);
			if (hoverRaf) cancelAnimationFrame(hoverRaf);
			setHover([]);
			host.removeEventListener("pointerdown", begin);
			host.removeEventListener("pointermove", onMove, true);
			host.removeEventListener("pointerleave", onLeave);
			host.removeEventListener("dblclick", onDoubleClick, true);
			window.removeEventListener("pointerup", end);
			window.removeEventListener("pointercancel", end);
			host.removeEventListener("scroll", dismiss);
			document.removeEventListener("selectionchange", onSelectionChange);
		};
	}, [
		enabled,
		root,
		docId,
		docCapRef,
		engineRef,
		itemsByPage,
		setSelectionMenu,
		sentenceHover,
	]);
	useEffect(() => {
		if (enabled) return () => closeSelectionMenu();
	}, [enabled, closeSelectionMenu]);
}
