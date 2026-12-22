/**
 * Page-fraction boxes of a translation-overlay selection.
 *
 * The saved annotation keeps the English glyph boxes and, when the selection
 * was made on a translation, these boxes too. The toolbar, the right-rail
 * note chip, and the tint drawn while that chip is open follow these boxes.
 */

import type { Rect } from "@embedpdf/models";
import { clamp01 } from "@/lib/core/math";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import { groupReadingLines } from "@/lib/pdf/layout/reading-order";

export type ClientRectLike = {
	left: number;
	top: number;
	width: number;
	height: number;
};

export type PageFrame = {
	pageIndex: number;
	left: number;
	top: number;
	width: number;
	height: number;
};

export type VisibleSelectionPage = {
	/** The source boxes locate a sentence, while the user selected only part of it. */
	sourceHint?: boolean;
	/** Transient input for a deferred lookup on save, never stored in the mark. */
	sourcePair?: {
		source: string;
		translated: string;
		selected: string;
		glyphs: readonly Rect[];
	};
	/** 0-based page index, same as EmbedPDF. */
	pageIndex: number;
	rects: PdfAskNormalizedRect[];
};

const MIN_CLIENT_PX = 0.5;
/** Same line rule as the English glyph highlight (`selection-appearance.ts`). */
const MIN_VERTICAL_OVERLAP = 0.5;
/** Justification and sentence-span seams stay inside one band; a column gutter does not. */
const MAX_GAP_FACTOR = 2.5;

function verticalOverlapRatio(
	first: ClientRectLike,
	second: ClientRectLike,
): number {
	const top = Math.max(first.top, second.top);
	const bottom = Math.min(first.top + first.height, second.top + second.height);
	const overlap = Math.max(0, bottom - top);
	const minHeight = Math.min(first.height, second.height);
	return minHeight > 0 ? overlap / minHeight : 0;
}

/**
 * Join selection fragments that sit on one visual line.
 *
 * A translation paragraph is split into sentence spans, and justified CJK
 * yields a client rect per character. Native `::selection` paints each of
 * those separately, so a drag looks like disconnected blocks. English text
 * selection unions glyph boxes on the same line; this is that union for DOM
 * client rects, in document order.
 */
export function mergeClientRectsIntoLines(
	rects: readonly ClientRectLike[],
): ClientRectLike[] {
	const merged: ClientRectLike[] = [];
	for (const rect of rects) {
		if (rect.width < MIN_CLIENT_PX || rect.height < MIN_CLIENT_PX) continue;
		const previous = merged.at(-1);
		const glyph = Math.min(
			rect.width,
			rect.height,
			previous?.height ?? rect.height,
		);
		const maximumGap = Math.max(glyph, 1) * MAX_GAP_FACTOR;
		const gap = previous
			? rect.left - (previous.left + previous.width)
			: Number.POSITIVE_INFINITY;
		if (
			!previous ||
			verticalOverlapRatio(previous, rect) < MIN_VERTICAL_OVERLAP ||
			gap > maximumGap
		) {
			merged.push({
				left: rect.left,
				top: rect.top,
				width: rect.width,
				height: rect.height,
			});
			continue;
		}
		const left = Math.min(previous.left, rect.left);
		const top = Math.min(previous.top, rect.top);
		const right = Math.max(
			previous.left + previous.width,
			rect.left + rect.width,
		);
		const bottom = Math.max(
			previous.top + previous.height,
			rect.top + rect.height,
		);
		previous.left = left;
		previous.top = top;
		previous.width = right - left;
		previous.height = bottom - top;
	}
	return separateStackedLines(merged);
}

/** Keep a partial DOM selection at the full text line's vertical extent. */
export function fullLineSelectionRects(
	selected: readonly ClientRectLike[],
	fullLines: readonly ClientRectLike[],
): ClientRectLike[] {
	return selected.map((rect) => {
		const line = fullLines
			.filter(
				(line) =>
					verticalOverlapRatio(rect, line) >= MIN_VERTICAL_OVERLAP &&
					rect.left < line.left + line.width &&
					rect.left + rect.width > line.left,
			)
			.sort(
				(a, b) => Math.abs(a.top - rect.top) - Math.abs(b.top - rect.top),
			)[0];
		return line ? { ...rect, top: line.top, height: line.height } : { ...rect };
	});
}

/** Complete paragraph line boxes, shared by native drag and sentence hover. */
export function translatedSelectionLineRects(
	root: HTMLElement,
	range: Range,
): ClientRectLike[] {
	const ancestor = range.commonAncestorContainer;
	const block = (
		ancestor instanceof Element ? ancestor : ancestor.parentElement
	)?.closest<HTMLElement>("[data-layout-item]");
	const items =
		block && root.contains(block)
			? [block]
			: Array.from(
					root.querySelectorAll<HTMLElement>("[data-layout-item]"),
				).filter((item) => range.intersectsNode(item));
	const fullLines = items.flatMap((item) => {
		const whole = document.createRange();
		whole.selectNodeContents(item);
		return mergeClientRectsIntoLines(Array.from(whole.getClientRects()));
	});
	return fullLineSelectionRects(
		mergeClientRectsIntoLines(Array.from(range.getClientRects())),
		fullLines,
	);
}

export type SentenceRectEntry = {
	index: number;
	rects: readonly ClientRectLike[];
};

/**
 * Find the sentence index at `(x, y)`, bridging inter-line leading gaps and
 * inter-sentence spaces at their midpoints while keeping outer margins tight.
 */
export function sentenceIndexAtPoint(
	entries: readonly SentenceRectEntry[],
	x: number,
	y: number,
): number {
	type Segment = {
		index: number;
		left: number;
		top: number;
		right: number;
		bottom: number;
		width: number;
		height: number;
	};
	const segments: Segment[] = [];
	for (const entry of entries) {
		for (const rect of entry.rects) {
			if (rect.width < MIN_CLIENT_PX || rect.height < MIN_CLIENT_PX) continue;
			const right = rect.left + rect.width;
			const bottom = rect.top + rect.height;
			if (x >= rect.left && x <= right && y >= rect.top && y <= bottom) {
				return entry.index;
			}
			segments.push({
				index: entry.index,
				left: rect.left,
				top: rect.top,
				right,
				bottom,
				width: rect.width,
				height: rect.height,
			});
		}
	}
	if (!segments.length) return -1;

	const lines = groupReadingLines(segments, (seg) => ({
		x: seg.left,
		y: seg.top,
		width: seg.width,
		height: seg.height,
	})).map((line) => ({
		...line,
		left: Math.min(...line.items.map((item) => item.left)),
		right: Math.max(...line.items.map((item) => item.right)),
	}));

	for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
		const line = lines[lineIndex];
		if (!line) continue;
		const overlaps = (other: (typeof lines)[number]) =>
			line.left < other.right && other.left < line.right;
		let previous: (typeof lines)[number] | undefined;
		for (let i = lineIndex - 1; i >= 0; i -= 1) {
			const candidate = lines[i];
			if (candidate && overlaps(candidate)) {
				previous = candidate;
				break;
			}
		}
		let next: (typeof lines)[number] | undefined;
		for (let i = lineIndex + 1; i < lines.length; i += 1) {
			const candidate = lines[i];
			if (candidate && overlaps(candidate)) {
				next = candidate;
				break;
			}
		}
		const hitTop = previous
			? Math.min(line.top, (previous.bottom + line.top) / 2)
			: line.top;
		const hitBottom = next
			? Math.max(line.bottom, (line.bottom + next.top) / 2)
			: line.bottom;
		if (y < hitTop || y > hitBottom) continue;

		const lineHeight = Math.max(1, line.bottom - line.top);
		const maxHorizontalGap = lineHeight * MAX_GAP_FACTOR;
		for (let i = 0; i < line.items.length; i += 1) {
			const seg = line.items[i];
			if (!seg) continue;
			const prevSeg = i > 0 ? line.items[i - 1] : undefined;
			const nextSeg = i + 1 < line.items.length ? line.items[i + 1] : undefined;
			const hitLeft =
				prevSeg && seg.left - prevSeg.right <= maxHorizontalGap
					? Math.min(seg.left, (prevSeg.right + seg.left) / 2)
					: seg.left;
			const hitRight =
				nextSeg && nextSeg.left - seg.right <= maxHorizontalGap
					? Math.max(seg.right, (seg.right + nextSeg.left) / 2)
					: seg.right;
			if (x >= hitLeft && x <= hitRight) return seg.index;
		}
	}
	return -1;
}

export function translatedSentenceAtPoint(
	target: Element,
	x: number,
	y: number,
): HTMLElement | null {
	const sentence = target.closest<HTMLElement>("[data-sentence]");
	if (sentence?.closest("[data-layout-item]")) return sentence;
	const block = target.closest<HTMLElement>("[data-layout-item]");
	if (!block) return null;
	const range = document.createRange();
	const lines = (node: HTMLElement) => {
		range.selectNodeContents(node);
		return mergeClientRectsIntoLines(Array.from(range.getClientRects()));
	};
	const fullLines = lines(block);
	// Empty outer margins cannot belong to any sentence, while gaps between
	// consecutive lines of the block bridge at their midpoint.
	if (sentenceIndexAtPoint([{ index: 0, rects: fullLines }], x, y) < 0) {
		return null;
	}
	const spans = block.querySelectorAll<HTMLElement>("[data-sentence]");
	if (!spans.length) return block;
	const entries = Array.from(spans, (span, index) => ({
		index,
		rects: fullLineSelectionRects(lines(span), fullLines),
	}));
	const hit = sentenceIndexAtPoint(entries, x, y);
	return hit >= 0 ? (spans[hit] ?? null) : null;
}

/**
 * Reflow gives every character the font's full height, which is taller than
 * the gap to the next baseline. Each line stays its own band, but the two
 * bands share a strip. Split that strip so the highlight is not painted twice.
 */
function separateStackedLines(rects: ClientRectLike[]): ClientRectLike[] {
	const lines = rects.map((rect) => ({ ...rect }));
	for (let index = 1; index < lines.length; index += 1) {
		const previous = lines[index - 1];
		const current = lines[index];
		if (!previous || !current) continue;
		const overlap = previous.top + previous.height - current.top;
		const minHeight = Math.min(previous.height, current.height);
		if (overlap <= 0 || minHeight <= 0) continue;
		if (overlap >= minHeight * MIN_VERTICAL_OVERLAP) continue;
		const shared =
			Math.min(previous.left + previous.width, current.left + current.width) -
			Math.max(previous.left, current.left);
		if (shared <= 0) continue;
		const mid = current.top + overlap / 2;
		const bottom = current.top + current.height;
		previous.height = mid - previous.top;
		current.top = mid;
		current.height = bottom - mid;
	}
	return lines;
}

function roundFraction(value: number): number {
	return Math.round(value * 1e6) / 1e6;
}

/**
 * Bucket client rects into the page whose box contains each rect's center.
 * Rects that hang off the page are clipped to it.
 */
export function visiblePagesFromClientRects(
	clientRects: readonly ClientRectLike[],
	pages: readonly PageFrame[],
): VisibleSelectionPage[] {
	const buckets = new Map<number, PdfAskNormalizedRect[]>();
	for (const rect of clientRects) {
		if (rect.width < MIN_CLIENT_PX || rect.height < MIN_CLIENT_PX) continue;
		const cx = rect.left + rect.width / 2;
		const cy = rect.top + rect.height / 2;
		const page = pages.find(
			(frame) =>
				frame.width > 0 &&
				frame.height > 0 &&
				cx >= frame.left &&
				cx <= frame.left + frame.width &&
				cy >= frame.top &&
				cy <= frame.top + frame.height,
		);
		if (!page) continue;
		const x0 = clamp01((rect.left - page.left) / page.width);
		const y0 = clamp01((rect.top - page.top) / page.height);
		const x1 = clamp01((rect.left + rect.width - page.left) / page.width);
		const y1 = clamp01((rect.top + rect.height - page.top) / page.height);
		const w = roundFraction(x1 - x0);
		const h = roundFraction(y1 - y0);
		if (w < 0.001 || h < 0.001) continue;
		const list = buckets.get(page.pageIndex) ?? [];
		list.push({
			x: roundFraction(x0),
			y: roundFraction(y0),
			w,
			h,
		});
		buckets.set(page.pageIndex, list);
	}
	return [...buckets.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([pageIndex, rects]) => ({ pageIndex, rects }));
}

/** Last visible page, and the top of its rects. Page number is 1-based. */
export function selectionAnchorFromVisible(
	pages: readonly VisibleSelectionPage[],
): { page: number; anchorY: number } | null {
	const chip = pages[pages.length - 1];
	if (!chip?.rects.length) return null;
	return {
		page: chip.pageIndex + 1,
		anchorY: Math.min(...chip.rects.map((rect) => rect.y)),
	};
}

/** Union bounds in page fractions. */
export function visibleBounds(
	rects: readonly PdfAskNormalizedRect[],
): { left: number; top: number; right: number; bottom: number } | null {
	if (!rects.length) return null;
	let left = 1;
	let top = 1;
	let right = 0;
	let bottom = 0;
	for (const rect of rects) {
		left = Math.min(left, rect.x);
		top = Math.min(top, rect.y);
		right = Math.max(right, rect.x + rect.w);
		bottom = Math.max(bottom, rect.y + rect.h);
	}
	return { left, top, right, bottom };
}

/** Union top-center in page fractions. */
export function visibleTopCenter(
	rects: readonly PdfAskNormalizedRect[],
): { x: number; y: number } | null {
	const bounds = visibleBounds(rects);
	if (!bounds) return null;
	return { x: (bounds.left + bounds.right) / 2, y: bounds.top };
}

/**
 * Screen point for the floating toolbar. Prefers `preferredPageIndex` when
 * that page has visible rects; otherwise the last page. `top` / `bottom` let
 * the menu open on the side where the gesture ended.
 */
export function visibleMenuPoint(
	pages: readonly VisibleSelectionPage[],
	preferredPageIndex: number,
	pageBox: (pageIndex: number) => PageFrame | null,
	cursorXFraction?: number,
): {
	x: number;
	y: number;
	top: number;
	bottom: number;
	cursorX?: number;
} | null {
	if (!pages.length) return null;
	const page =
		pages.find((item) => item.pageIndex === preferredPageIndex) ??
		pages[pages.length - 1];
	if (!page) return null;
	const bounds = visibleBounds(page.rects);
	const box = pageBox(page.pageIndex);
	if (!bounds || !box || box.width <= 0 || box.height <= 0) return null;
	const top = box.top + bounds.top * box.height;
	const cursorX =
		cursorXFraction != null
			? box.left + cursorXFraction * box.width
			: undefined;
	return {
		x: box.left + ((bounds.left + bounds.right) / 2) * box.width,
		y: top,
		top,
		bottom: box.top + bounds.bottom * box.height,
		cursorX,
	};
}
