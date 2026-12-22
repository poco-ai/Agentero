/**
 * Turn a DOM selection on the full-document translation overlay into the same
 * floating menu the English text layer uses.
 *
 * The menu's quote is the English sentence (or the whole block when that block
 * has no sentence pairs). Copy stays the visible translation. Listeners attach
 * only while layout translation is painted on the main viewer.
 */

import type { PdfEngine, Rect } from "@embedpdf/models";
import type { useDocumentManagerCapability } from "@embedpdf/plugin-document-manager/react";
import type { FormattedSelection } from "@embedpdf/plugin-selection/react";
import { type RefObject, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
	anchorFromEmbedSelection,
	EMBED_PAGE_ATTR,
	pageElByIndex,
	rectBottomCenterScreen,
} from "@/components/viewer/pdf/coords";
import {
	type ClippedTranslationRange,
	clippedPartsFor,
	translationPageFrames,
	useTranslationSelectionBands,
} from "@/components/viewer/pdf/hooks/use-translation-selection-bands";
import { clearDomSelectionInside } from "@/components/viewer/pdf/host-dom";
import { layoutElementActionStore } from "@/components/viewer/pdf/layout-element-action-store";
import {
	holdLayoutSentenceHover,
	sentenceForActivation,
} from "@/components/viewer/pdf/layout-sentence-hover";
import type { SelectionMenuState } from "@/components/viewer/pdf/types";
import {
	selectionFocusRect,
	selectionSideFromSelection,
} from "@/lib/agent/selection-side";
import { publishSelection } from "@/lib/agent/selection-store";
import { coversSentence } from "@/lib/pdf/highlight/sentence-tint";
import { LAYOUT_REGION_CLICK_MOVE_TOLERANCE_PX } from "@/lib/pdf/layout/click-guard";
import {
	clipElementDragHits,
	elementDragAnchorAt,
	elementDragBoxFromPoints,
	elementDragHitKey,
	elementDragSelectionRanges,
	elementDragTargetsFromDom,
	trimRangeToParts,
} from "@/lib/pdf/layout/element-drag-clip";
import {
	bboxToPageRect,
	locateSelectionGlyphs,
	type TranslationPagePick,
	type TranslationSelection,
	translationHitsFromRange,
	translationSelectionFromHits,
	translationTextFromRange,
} from "@/lib/pdf/layout/layout-sentence-selection";
import { layoutSentenceScope } from "@/lib/pdf/layout/store";
import { clearTranslationSelectionBands } from "@/lib/pdf/layout/translation-selection-bands";
import type { LayoutTranslateItem } from "@/lib/pdf/layout/types";
import {
	translatedSelectionLineRects,
	translatedSentenceAtPoint,
	visibleMenuPoint,
	visiblePagesFromClientRects,
} from "@/lib/pdf/layout/visible-selection-rects";
import { wordRangeAtPoint } from "@/lib/pdf/layout/word-bounds";
import { holdLinkPreviewDrag } from "@/lib/pdf/link-preview-drag";
import {
	mergeTightGlyphRects,
	unionRectsAll,
} from "@/lib/pdf/selection-appearance";
import { loadSettings } from "@/lib/settings/store";
import { langsFromSettings } from "@/lib/translate/lang";

type DocumentManagerCapability = ReturnType<
	typeof useDocumentManagerCapability
>["provides"];

export type UsePdfTranslationSelectionOptions = {
	/** Main viewer with the translation overlay painted. */
	enabled: boolean;
	hostRef: RefObject<HTMLDivElement | null>;
	zoomRef: RefObject<number>;
	engineRef: RefObject<PdfEngine | null>;
	docCapRef: RefObject<DocumentManagerCapability>;
	docId: string;
	itemsByPage: ReadonlyMap<number, readonly LayoutTranslateItem[]>;
	selectionMenu: SelectionMenuState | null;
	setSelectionMenu: (menu: SelectionMenuState | null) => void;
	closeSelectionMenu: () => void;
	paperRelPath: string | null;
	paperAbsPath: string | null;
	sourcePdfKey?: string;
	/**
	 * Whole-sentence double-click. Off selects the word under the pointer
	 * and does not pin the sentence wash. Default on.
	 */
	sentenceSelection?: boolean;
};

function caretInsideLayoutItem(host: HTMLElement | null): boolean {
	if (!host) return false;
	const selection = window.getSelection();
	const node = selection?.anchorNode;
	if (!node) return false;
	const el = node instanceof Element ? node : node.parentElement;
	return Boolean(el && host.contains(el) && el.closest("[data-layout-item]"));
}

function elementSelectionActive(docId: string): boolean {
	return (
		layoutElementActionStore.getState().selectionDocumentId ===
		layoutSentenceScope(docId)
	);
}

function hostRange(host: HTMLElement): Range | null {
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
		return null;
	}
	const range = selection.getRangeAt(0);
	const node = range.commonAncestorContainer;
	const el = node instanceof Element ? node : node.parentElement;
	if (!el || !host.contains(el)) return null;
	return range;
}

export async function locatePages(
	engine: PdfEngine | null,
	docCap: DocumentManagerCapability,
	docId: string,
	selection: TranslationSelection,
	generation: () => boolean,
): Promise<FormattedSelection[] | null> {
	if (!selection.canLocate) return [];
	const doc = docCap?.getDocument(docId);
	const grouped = new Map<number, TranslationPagePick[]>();
	for (const pick of selection.pages) {
		const list = grouped.get(pick.pageIndex) ?? [];
		list.push(pick);
		grouped.set(pick.pageIndex, list);
	}
	const formatted: FormattedSelection[] = [];
	for (const [pageIndex, picks] of grouped) {
		if (!generation()) return null;
		const page = doc?.pages[pageIndex];
		const size = page?.size;
		if (!page || !size || size.width <= 0 || size.height <= 0) return [];
		let glyphs: { text: string; rect: Rect }[] = [];
		if (engine && doc && picks.some((pick) => !pick.glyphRects?.length)) {
			try {
				const raw = await engine.getPageGlyphs(doc, page).toPromise();
				if (!generation()) return null;
				const text = await engine
					.getTextSlices(
						doc,
						raw.map((_, charIndex) => ({
							pageIndex,
							charIndex,
							charCount: 1,
							rawCharacters: true,
						})),
					)
					.toPromise();
				glyphs = raw.map((glyph, index) => ({
					text: text[index] ?? "",
					rect: {
						origin: glyph.tightOrigin ?? glyph.origin,
						size: glyph.tightSize ?? glyph.size,
					},
				}));
			} catch {
				glyphs = [];
			}
		}
		if (!generation()) return null;
		const locatePick = (pick: TranslationPagePick): Rect[] => {
			if (pick.glyphRects?.length) return pick.glyphRects;
			const located = locateSelectionGlyphs(
				pick,
				glyphs,
				size.width,
				size.height,
			);
			if (located.length) {
				pick.glyphRects = located;
				return located;
			}
			// The whole block is the annotation only when the selection is that
			// block. A sentence that missed the text layer must not fill the block.
			if (pick.wholeBlock) {
				return [bboxToPageRect(pick.bbox, size.width, size.height)];
			}
			return [];
		};
		const rectsByBlock = new Map<TranslationPagePick["bbox"], Rect[]>();
		for (const pick of picks) {
			const located = locatePick(pick).filter(
				(rect) => rect.size.width > 0 && rect.size.height > 0,
			);
			// Do not persist only the locatable pieces of a multi-sentence selection.
			if (!located.length) return [];
			const rects = rectsByBlock.get(pick.bbox);
			if (rects) rects.push(...located);
			else rectsByBlock.set(pick.bbox, located);
		}
		const segmentRects = [...rectsByBlock.values()].flatMap(
			mergeTightGlyphRects,
		);
		const rect = unionRectsAll(segmentRects);
		if (!rect) return [];
		formatted.push({ pageIndex, rect, segmentRects });
	}
	return formatted;
}

export function usePdfTranslationSelection({
	enabled,
	hostRef,
	zoomRef,
	engineRef,
	docCapRef,
	docId,
	itemsByPage,
	selectionMenu,
	setSelectionMenu,
	closeSelectionMenu,
	paperRelPath,
	paperAbsPath,
	sourcePdfKey,
	sentenceSelection = true,
}: UsePdfTranslationSelectionOptions): void {
	const { i18n } = useTranslation();
	const itemsRef = useRef(itemsByPage);
	itemsRef.current = itemsByPage;
	const menuRef = useRef(selectionMenu);
	menuRef.current = selectionMenu;
	const langRef = useRef(i18n.language);
	langRef.current = i18n.language;
	const sentenceSelectionRef = useRef(sentenceSelection);
	sentenceSelectionRef.current = sentenceSelection;
	const genRef = useRef(0);
	const clippedRef = useRef<ClippedTranslationRange | null>(null);
	useTranslationSelectionBands(docId, hostRef, enabled, clippedRef);

	useEffect(() => {
		if (enabled || !menuRef.current?.fromTranslation) return;
		closeSelectionMenu();
	}, [enabled, closeSelectionMenu]);

	useEffect(() => {
		if (!enabled) return;
		const host = hostRef.current;
		if (!host) return;
		let disposed = false;
		let visible = true;
		let pointerDown = false;
		let pointerId: number | null = null;
		let strokeOrigin: { x: number; y: number } | null = null;
		let dragClip: {
			box: ReturnType<typeof elementDragBoxFromPoints>;
			down: { x: number; y: number };
		} | null = null;
		let releaseDrag: (() => void) | null = null;
		let releaseFrame = 0;
		const inflight = new Set<number>();
		const reset = () => {
			genRef.current += 1;
			pointerDown = false;
			pointerId = null;
			strokeOrigin = null;
			dragClip = null;
			clippedRef.current = null;
			inflight.clear();
			if (releaseFrame) cancelAnimationFrame(releaseFrame);
			releaseFrame = 0;
			clearTranslationSelectionBands(docId);
			releaseDrag?.();
			releaseDrag = null;
		};
		// Dockview retains hidden tabs. Visibility, rather than workspace focus,
		// ends a drag so a visible split pane can still select translated text.
		const observer =
			typeof IntersectionObserver === "undefined"
				? null
				: new IntersectionObserver((entries) => {
						visible = entries.some((entry) => entry.isIntersecting);
						if (visible) return;
						reset();
						clearDomSelectionInside(host);
						if (menuRef.current?.fromTranslation) setSelectionMenu(null);
					});
		observer?.observe(host);

		// Drop the hold once the locate has settled and React has painted the
		// selection menu, which suppresses previews on its own. A locate that
		// finishes mid-drag must not release early.
		const scheduleReleaseDrag = () => {
			if (releaseFrame || !releaseDrag) return;
			releaseFrame = requestAnimationFrame(() => {
				releaseFrame = 0;
				if (pointerDown || inflight.size > 0) return;
				releaseDrag?.();
				releaseDrag = null;
			});
		};

		const commit = () => {
			if (!visible) return;
			const root = hostRef.current;
			if (!root) return;
			let range = hostRange(root);
			if (!range) {
				clippedRef.current = null;
				// Do not bump the generation. A focus move collapses the range
				// after pointerup, and that must not cancel the locate already
				// started for the text the reader just selected.
				if (menuRef.current?.fromTranslation && caretInsideLayoutItem(root)) {
					closeSelectionMenu();
				}
				return;
			}
			if (clippedPartsFor(range, clippedRef.current)) return;
			const generation = ++genRef.current;
			const alive = () => genRef.current === generation;
			const items = [...itemsRef.current.values()].flat();
			let hits = translationHitsFromRange(range, root);
			let clippedParts: Range[] | undefined;
			if (dragClip && elementSelectionActive(docId) && hits.length > 0) {
				const targets = elementDragTargetsFromDom(root, items, range);
				const clipped = clipElementDragHits(
					hits,
					targets,
					dragClip.box,
					elementDragAnchorAt(targets, dragClip.down),
				);
				clippedParts = elementDragSelectionRanges(
					range,
					root,
					new Set(clipped.map(elementDragHitKey)),
				);
				if (clipped.length < hits.length) {
					const selection = window.getSelection();
					const backward = selectionSideFromSelection(selection) === "above";
					const trimmed = range.cloneRange();
					if (trimRangeToParts(trimmed, clippedParts) && selection) {
						if (trimmed.collapsed) {
							selection.removeAllRanges();
						} else {
							const start = [
								trimmed.startContainer,
								trimmed.startOffset,
							] as const;
							const end = [trimmed.endContainer, trimmed.endOffset] as const;
							const [base, focus] = backward ? [end, start] : [start, end];
							selection.setBaseAndExtent(...base, ...focus);
						}
						range = trimmed;
					}
				}
				clippedRef.current = { range: range.cloneRange(), parts: clippedParts };
				hits = clipped;
			}
			if (!hits.length) {
				if (dragClip && elementSelectionActive(docId)) closeSelectionMenu();
				return;
			}
			const selectedText = range.toString();
			const lastHit = hits.at(-1);
			const preferredPageIndex = items.find(
				(item) => item.id === lastHit?.itemId,
			)?.pageIndex;
			const targetLang = langsFromSettings(
				loadSettings().translate,
				langRef.current ?? "en",
			).targetLang;
			const resolved = translationSelectionFromHits(
				hits,
				items,
				targetLang,
				clippedParts
					? clippedParts.map((part) => part.toString()).join(" ")
					: translationTextFromRange(range, root),
			);
			if (!resolved) return;
			void (async () => {
				inflight.add(generation);
				try {
					const pages = await locatePages(
						engineRef.current,
						docCapRef.current,
						docId,
						resolved,
						alive,
					);
					if (!pages || !alive()) return;
					const live = hostRange(root);
					if (
						!live ||
						live.toString() !== selectedText ||
						translationHitsFromRange(live, root).length === 0 ||
						!alive()
					) {
						return;
					}
					const doc = docCapRef.current?.getDocument(docId);
					const anchorPage =
						pages.find((page) => page.pageIndex === preferredPageIndex) ??
						pages.at(-1);
					const pageIndex =
						anchorPage?.pageIndex ??
						preferredPageIndex ??
						resolved.pages.at(-1)?.pageIndex;
					if (pageIndex == null) return;
					// A geometry miss still has a quote for copy and chat. It has no
					// original rectangles for a persisted highlight or note.
					const anchor = anchorFromEmbedSelection(
						pages,
						resolved.quote,
						(pageIndex) => doc?.pages[pageIndex]?.size ?? null,
						"selection",
						pageIndex,
					) ?? {
						page: pageIndex + 1,
						rects: [],
						quote: resolved.quote,
						trigger: "selection" as const,
					};
					const frames = translationPageFrames(root);
					const visiblePages = visiblePagesFromClientRects(
						(clippedParts ?? [live]).flatMap((part) =>
							translatedSelectionLineRects(root, part),
						),
						frames,
					);
					if (!coversSentence(resolved.copyText, resolved.paired)) {
						for (const page of visiblePages) page.sourceHint = true;
						const pick = resolved.pages[0];
						if (
							visiblePages.length === 1 &&
							resolved.pages.length === 1 &&
							hits.length === 1 &&
							hits[0].sentenceIndex !== null &&
							pick.glyphRects?.length &&
							pick.locateText === resolved.quote
						) {
							visiblePages[0].sourcePair = {
								source: pick.locateText,
								translated: resolved.paired,
								selected: resolved.copyText,
								glyphs: pick.glyphRects,
							};
						}
					}
					const pageEl = pageElByIndex(root, pageIndex);
					const domSelection = window.getSelection();
					const side = selectionSideFromSelection(domSelection);
					const focusRect = selectionFocusRect(domSelection);
					const anchorFrame = frames.find(
						(frame) => frame.pageIndex === pageIndex,
					);
					const cursorXFraction =
						focusRect && anchorFrame && anchorFrame.width > 0
							? (focusRect.left - anchorFrame.left) / anchorFrame.width
							: undefined;
					const visibleScreen = visibleMenuPoint(
						visiblePages,
						pageIndex,
						(pageIndex) =>
							frames.find((frame) => frame.pageIndex === pageIndex) ?? null,
						cursorXFraction,
					);
					const fallbackBox =
						!visibleScreen && pageEl && anchorPage
							? rectBottomCenterScreen(pageEl, anchorPage.rect, zoomRef.current)
							: null;
					const screen = visibleScreen
						? { ...visibleScreen, side }
						: fallbackBox
							? {
									x: fallbackBox.x,
									y: fallbackBox.top,
									top: fallbackBox.top,
									bottom: fallbackBox.bottom,
									side,
									cursorX: focusRect?.left,
								}
							: null;
					if (!screen || !alive()) return;
					setSelectionMenu({
						screen,
						cursorXFraction,
						anchor,
						pages,
						copyText: resolved.copyText,
						fromTranslation: true,
						pairedTranslation: resolved.paired || undefined,
						visiblePages: visiblePages.length ? visiblePages : undefined,
					});
					publishSelection({
						text: resolved.quote,
						sourcePath: paperRelPath ?? paperAbsPath ?? "PDF",
						origin: "pdf",
						page: anchor.page,
						rects: anchor.rects,
						paperAbsPath: paperAbsPath ?? undefined,
						sourcePdfKey,
						context: resolved.paired
							? { status: "unavailable", translation: resolved.paired }
							: undefined,
					});
				} finally {
					inflight.delete(generation);
					if (!disposed && visible && !pointerDown) scheduleReleaseDrag();
				}
			})();
		};

		const onPointerDown = (event: PointerEvent) => {
			if (!visible || event.button !== 0) return;
			dragClip = null;
			clippedRef.current = null;
			strokeOrigin = null;
			pointerDown = true;
			pointerId = event.pointerId;
			const target =
				event.target instanceof Element
					? event.target
					: event.target instanceof Node
						? event.target.parentElement
						: null;
			if (!target) return;
			const onTranslation = target.closest("[data-layout-item]");
			if (
				elementSelectionActive(docId) &&
				(onTranslation ||
					(target.closest(`[${EMBED_PAGE_ATTR}]`) &&
						!target.closest(
							"[data-pdf-chrome], [data-layout-element], button",
						)))
			) {
				strokeOrigin = { x: event.clientX, y: event.clientY };
			}
			if (onTranslation && !releaseDrag) releaseDrag = holdLinkPreviewDrag();
		};
		const onPointerUp = (event: PointerEvent) => {
			if (!pointerDown || event.pointerId !== pointerId) return;
			pointerDown = false;
			pointerId = null;
			if (strokeOrigin && event.type === "pointerup") {
				const end = { x: event.clientX, y: event.clientY };
				const distance = Math.hypot(
					end.x - strokeOrigin.x,
					end.y - strokeOrigin.y,
				);
				if (distance > LAYOUT_REGION_CLICK_MOVE_TOLERANCE_PX) {
					dragClip = {
						box: elementDragBoxFromPoints(strokeOrigin, end),
						down: strokeOrigin,
					};
				}
			}
			strokeOrigin = null;
			commit();
			scheduleReleaseDrag();
		};
		const onKeyDown = () => {
			if (!pointerDown) dragClip = null;
		};
		const onSelectionChange = () => {
			if (!visible) return;
			if (pointerDown) return;
			commit();
		};

		const onDoubleClick = (event: MouseEvent) => {
			const target = event.target;
			if (
				!visible ||
				!(target instanceof Element) ||
				target.closest("[data-pdf-chrome], [data-selection-menu]")
			)
				return;
			const sentence = translatedSentenceAtPoint(
				target,
				event.clientX,
				event.clientY,
			);
			if (!sentence || !host.contains(sentence)) return;
			dragClip = null;
			clippedRef.current = null;
			if (!sentenceSelectionRef.current) {
				const word = wordRangeAtPoint(sentence, event.clientX, event.clientY);
				if (!word) return;
				event.preventDefault();
				event.stopPropagation();
				const selection = window.getSelection();
				selection?.removeAllRanges();
				selection?.addRange(word);
				pointerDown = false;
				commit();
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const item = sentence.closest<HTMLElement>("[data-layout-item]");
			const page = sentence.closest<HTMLElement>(`[${EMBED_PAGE_ATTR}]`);
			const index = sentence.getAttribute("data-sentence");
			if (item && page && index !== null) {
				sentenceForActivation({
					docId,
					regionId: item.dataset.layoutItem ?? "",
					pageIndex: Number(page.getAttribute(EMBED_PAGE_ATTR)),
					x: 0,
					y: 0,
					span: {
						itemId: item.dataset.layoutItem ?? "",
						sentenceIndex: Number(index),
					},
				});
				holdLayoutSentenceHover(docId);
			}
			const range = document.createRange();
			range.selectNodeContents(sentence);
			const selection = window.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			pointerDown = false;
			commit();
		};
		host.addEventListener("dblclick", onDoubleClick, true);
		host.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("pointerup", onPointerUp, true);
		document.addEventListener("pointercancel", onPointerUp, true);
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("selectionchange", onSelectionChange);
		return () => {
			disposed = true;
			observer?.disconnect();
			reset();
			host.removeEventListener("dblclick", onDoubleClick, true);
			host.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("pointerup", onPointerUp, true);
			document.removeEventListener("pointercancel", onPointerUp, true);
			document.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("selectionchange", onSelectionChange);
		};
	}, [
		enabled,
		hostRef,
		zoomRef,
		engineRef,
		docCapRef,
		docId,
		setSelectionMenu,
		closeSelectionMenu,
		paperRelPath,
		paperAbsPath,
		sourcePdfKey,
	]);
}
