import type {
	PdfGlyphSlim,
	PdfPageGeometry,
	PdfRun,
	Rect,
} from "@embedpdf/models";
import type {
	FormattedSelection,
	SelectionRangeX,
} from "@embedpdf/plugin-selection";
import { LAYOUT_SIDEBAR_MIN_SCORE } from "@/lib/pdf/layout/constants";
import {
	isDisplayFormulaLabel,
	isInlineFormulaLabel,
} from "@/lib/pdf/layout/labels";
import { groupReadingLines } from "@/lib/pdf/layout/reading-order";
import { captionRoleFromText } from "@/lib/pdf/layout/title-text";
import {
	isReferenceLayoutLabel,
	isReferenceSectionTitle,
} from "@/lib/pdf/layout/translation-exclusions";
import type { PdfLayoutRegion } from "@/lib/pdf/layout/types";

type TextFragment = {
	rect: Rect;
	charCount: number;
	averageGlyphWidth: number;
};

const GLYPH_FLAG_SPACE = 1;
const GLYPH_FLAG_EMPTY = 2;
const MAX_GLYPH_GAP_FACTOR = 2.5;
const MIN_VERTICAL_OVERLAP = 0.5;

function isFinitePositive(value: number | undefined): value is number {
	return value !== undefined && Number.isFinite(value) && value > 0;
}

function isFiniteNumber(value: number | undefined): value is number {
	return value !== undefined && Number.isFinite(value);
}

function glyphRect(glyph: PdfGlyphSlim): Rect | null {
	if (glyph.flags === GLYPH_FLAG_SPACE || glyph.flags === GLYPH_FLAG_EMPTY) {
		return null;
	}

	const { tightX, tightY, tightWidth, tightHeight } = glyph;
	if (
		isFiniteNumber(tightX) &&
		isFiniteNumber(tightY) &&
		isFinitePositive(tightWidth) &&
		isFinitePositive(tightHeight)
	) {
		return {
			origin: { x: tightX, y: tightY },
			size: { width: tightWidth, height: tightHeight },
		};
	}

	const { x, y, width, height } = glyph;

	if (
		!Number.isFinite(x) ||
		!Number.isFinite(y) ||
		!isFinitePositive(width) ||
		!isFinitePositive(height)
	) {
		return null;
	}

	return {
		origin: { x, y },
		size: { width, height },
	};
}

export { glyphRect as selectionGlyphInkRect };

/** Complete-page ink metrics shared by every partial selection on this geometry. */
const pageInkRects = new WeakMap<PdfPageGeometry, Rect[]>();
export function pageSelectionInkRects(
	geometry: PdfPageGeometry | undefined,
): Rect[] {
	if (!geometry) return [];
	const cached = pageInkRects.get(geometry);
	if (cached) return cached;
	const rects = geometry.runs.flatMap((run) =>
		run.glyphs.flatMap((glyph) => {
			const rect = glyphRect(glyph);
			return rect ? [rect] : [];
		}),
	);
	pageInkRects.set(geometry, rects);
	return rects;
}

function unionRects(first: Rect, second: Rect): Rect {
	const left = Math.min(first.origin.x, second.origin.x);
	const top = Math.min(first.origin.y, second.origin.y);
	const right = Math.max(
		first.origin.x + first.size.width,
		second.origin.x + second.size.width,
	);
	const bottom = Math.max(
		first.origin.y + first.size.height,
		second.origin.y + second.size.height,
	);
	return {
		origin: { x: left, y: top },
		size: { width: right - left, height: bottom - top },
	};
}

export function unionRectsAll(rects: Rect[]): Rect | null {
	if (!rects.length) return null;
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const r of rects) {
		minX = Math.min(minX, r.origin.x);
		minY = Math.min(minY, r.origin.y);
		maxX = Math.max(maxX, r.origin.x + r.size.width);
		maxY = Math.max(maxY, r.origin.y + r.size.height);
	}
	return {
		origin: { x: minX, y: minY },
		size: { width: maxX - minX, height: maxY - minY },
	};
}

function verticalOverlap(first: Rect, second: Rect): number {
	const top = Math.max(first.origin.y, second.origin.y);
	const bottom = Math.min(
		first.origin.y + first.size.height,
		second.origin.y + second.size.height,
	);
	return (
		Math.max(0, bottom - top) / Math.min(first.size.height, second.size.height)
	);
}

function sameVisualLine(first: Rect, second: Rect): boolean {
	return verticalOverlap(first, second) >= MIN_VERTICAL_OVERLAP;
}

function selectedRunFragments(
	run: PdfRun,
	selectionStart: number,
	selectionEnd: number,
	excludedRects: readonly Rect[] = [],
): TextFragment[] {
	const runStart = run.charStart;
	const runEnd = runStart + run.glyphs.length - 1;
	if (runEnd < selectionStart || runStart > selectionEnd) return [];

	const startIndex = Math.max(selectionStart, runStart) - runStart;
	const endIndex = Math.min(selectionEnd, runEnd) - runStart;
	const fragments: TextFragment[] = [];
	let currentRect: Rect | null = null;
	let glyphCount = 0;
	let glyphWidthSum = 0;

	const flush = () => {
		if (currentRect && glyphCount > 0) {
			fragments.push({
				rect: currentRect,
				charCount: glyphCount,
				averageGlyphWidth: glyphWidthSum / glyphCount,
			});
		}
		currentRect = null;
		glyphCount = 0;
		glyphWidthSum = 0;
	};

	for (let index = startIndex; index <= endIndex; index += 1) {
		const rect = glyphRect(run.glyphs[index]);
		if (!rect) continue;
		if (insideAnyRect(rect, excludedRects)) {
			flush();
			continue;
		}

		if (currentRect) {
			const gap =
				rect.origin.x - (currentRect.origin.x + currentRect.size.width);
			const averageWidth = glyphWidthSum / glyphCount;
			if (
				!sameVisualLine(currentRect, rect) ||
				gap > averageWidth * MAX_GLYPH_GAP_FACTOR ||
				gap < -averageWidth * MAX_GLYPH_GAP_FACTOR
			) {
				flush();
			}
		}

		currentRect = currentRect ? unionRects(currentRect, rect) : rect;
		glyphCount += 1;
		glyphWidthSum += rect.size.width;
	}

	flush();
	return fragments;
}

function mergeLineFragments(
	fragments: TextFragment[],
	excludedRects: readonly Rect[] = [],
): Rect[] {
	const merged: TextFragment[] = [];

	for (const fragment of fragments) {
		const previous = merged.at(-1);
		if (!previous || !sameVisualLine(previous.rect, fragment.rect)) {
			merged.push(fragment);
			continue;
		}

		const gap =
			fragment.rect.origin.x -
			(previous.rect.origin.x + previous.rect.size.width);
		const maximumGap =
			Math.max(previous.averageGlyphWidth, fragment.averageGlyphWidth) *
			MAX_GLYPH_GAP_FACTOR;
		const joined = unionRects(previous.rect, fragment.rect);
		const crossesExcluded = excludedRects.some(
			(box) =>
				joined.origin.x < box.origin.x + box.size.width &&
				joined.origin.x + joined.size.width > box.origin.x &&
				joined.origin.y < box.origin.y + box.size.height &&
				joined.origin.y + joined.size.height > box.origin.y,
		);
		if (gap > maximumGap || gap < -maximumGap || crossesExcluded) {
			merged.push(fragment);
			continue;
		}

		const charCount = previous.charCount + fragment.charCount;
		previous.averageGlyphWidth =
			(previous.averageGlyphWidth * previous.charCount +
				fragment.averageGlyphWidth * fragment.charCount) /
			charCount;
		previous.charCount = charCount;
		previous.rect = unionRects(previous.rect, fragment.rect);
	}

	return merged.map((fragment) => fragment.rect);
}

/** Turn matched glyphs in reading order into continuous bands on each line. */
export function mergeTightGlyphRects(rects: readonly Rect[]): Rect[] {
	return mergeLineFragments(
		rects.map((rect) => ({
			rect,
			charCount: 1,
			averageGlyphWidth: rect.size.width,
		})),
	);
}

function orderedSelection(selection: SelectionRangeX): SelectionRangeX {
	const startBeforeEnd =
		selection.start.page < selection.end.page ||
		(selection.start.page === selection.end.page &&
			selection.start.index <= selection.end.index);
	return startBeforeEnd
		? selection
		: { start: selection.end, end: selection.start };
}

/**
 * Glyph under the pointer-down.
 * EmbedPDF stores `selection` in reading order, so on one page `end` is the
 * later glyph, not the press. Callers pass the begin-selection index.
 * A cross-page drag still identifies the press by page when the index is absent.
 */
function selectionPressPointer(
	selection: SelectionRangeX,
	startPageIndex?: number | null,
	startCharIndex?: number | null,
): { page: number; index: number } {
	if (startPageIndex != null && startCharIndex != null) {
		return { page: startPageIndex, index: startCharIndex };
	}
	if (startPageIndex === selection.end.page) return selection.end;
	return selection.start;
}

function glyphAt(
	geometry: PdfPageGeometry | undefined,
	index: number,
): Rect | null {
	const run = geometry?.runs.find(
		(item) =>
			index >= item.charStart && index < item.charStart + item.glyphs.length,
	);
	const glyph = run?.glyphs[index - (run?.charStart ?? 0)];
	return glyph ? glyphRect(glyph) : null;
}

function insideAnyRect(rect: Rect, excluded: readonly Rect[]): boolean {
	const x = rect.origin.x + rect.size.width / 2;
	const y = rect.origin.y + rect.size.height / 2;
	return excluded.some(
		(box) =>
			x >= box.origin.x &&
			x <= box.origin.x + box.size.width &&
			y >= box.origin.y &&
			y <= box.origin.y + box.size.height,
	);
}

type SelectionInsertionRegion = Pick<
	PdfLayoutRegion,
	"pageIndex" | "kind" | "rect"
> &
	Partial<
		Pick<PdfLayoutRegion, "label" | "score" | "captionRole" | "text" | "title">
	>;

/** Standalone inserted blocks do not interrupt body selections. */
export function isSelectionInsertionRegion(
	region: SelectionInsertionRegion,
): boolean {
	// Raw regions keep local detections down to ~0.02, so body text and inline
	// math often sit under a weak box of another kind as well.
	if (region.score != null && region.score < LAYOUT_SIDEBAR_MIN_SCORE)
		return false;
	// Inline math belongs to the body sentence (it is selectable); display
	// equations stay out of the body flow.
	if (region.kind === "formula" && isInlineFormulaLabel(region.label))
		return false;
	if (
		[
			"table",
			"image",
			"chart",
			"algorithm",
			"figure_title",
			"formula",
			"formula_number",
		].includes(region.kind)
	)
		return true;
	if (
		["footnote", "vision_footnote", "aside_text", "footer", "seal"].includes(
			region.label?.trim().toLowerCase() ?? "",
		)
	)
		return true;
	if (isReferenceLayoutLabel(region.label ?? "")) return true;
	if (region.captionRole && region.captionRole !== "other") return true;
	// Some providers label numbered table/figure captions as headings.
	const text = region.text ?? region.title ?? "";
	if (region.kind === "header" && isReferenceSectionTitle(text)) return true;
	return (
		region.kind === "header" &&
		/\d/u.test(text) &&
		["figure_main", "table_main", "algorithm_main"].includes(
			captionRoleFromText(text),
		)
	);
}

const inlineSelectionFormulaCache = new WeakMap<
	PdfPageGeometry,
	WeakMap<SelectionInsertionRegion, boolean>
>();

/**
 * A formula box that only covers an interior slice of a prose line is a
 * mislabeled word. Standalone display equations have no prose on both sides.
 */
function formulaIsInteriorOfProseLine(
	region: SelectionInsertionRegion,
	geometry: PdfPageGeometry,
	regions: readonly SelectionInsertionRegion[],
): boolean {
	const { x, y, w, h } = region.rect;
	const numbers = regions
		.filter(
			(other) =>
				other.pageIndex === region.pageIndex &&
				other.kind === "formula_number" &&
				isSelectionInsertionRegion(other),
		)
		.map(({ rect }) => ({
			origin: { x: rect.x, y: rect.y },
			size: { width: rect.w, height: rect.h },
		}));
	const centerY = y + h / 2;
	let left = 0;
	let right = 0;
	let inside = 0;
	for (const run of geometry.runs) {
		for (const glyph of run.glyphs) {
			const rect = glyphRect(glyph);
			if (!rect || insideAnyRect(rect, numbers)) continue;
			const midY = rect.origin.y + rect.size.height / 2;
			const band = Math.max(rect.size.height, h * 0.45);
			if (Math.abs(midY - centerY) > band * 0.65) continue;
			const midX = rect.origin.x + rect.size.width / 2;
			if (midX >= x && midX <= x + w) {
				inside++;
				continue;
			}
			const gap =
				midX < x
					? x - (rect.origin.x + rect.size.width)
					: rect.origin.x - (x + w);
			if (gap > Math.max(8, rect.size.height * 1.5)) continue;
			if (midX < x) left++;
			else right++;
		}
	}
	return left >= 2 && right >= 2 && left + right > inside;
}

/** Adjacent prose on the same line keeps a detected formula in the body flow. */
export function isInlineSelectionFormula(
	region: SelectionInsertionRegion,
	geometry: PdfPageGeometry | undefined,
	regions: readonly SelectionInsertionRegion[],
): boolean {
	if (region.kind !== "formula" || !geometry) return false;
	const cached = inlineSelectionFormulaCache.get(geometry)?.get(region);
	if (cached != null) return cached;
	// A display label still loses when the box only punches a word out of a
	// prose line. A standalone equation keeps the label.
	let inline = formulaIsInteriorOfProseLine(region, geometry, regions);
	if (!inline && !isDisplayFormulaLabel(region.label)) {
		inline = formulaHasInlineNeighbours(region, geometry, regions);
	}
	const byRegion =
		inlineSelectionFormulaCache.get(geometry) ??
		new WeakMap<SelectionInsertionRegion, boolean>();
	byRegion.set(region, inline);
	inlineSelectionFormulaCache.set(geometry, byRegion);
	return inline;
}

function formulaHasInlineNeighbours(
	region: SelectionInsertionRegion,
	geometry: PdfPageGeometry,
	regions: readonly SelectionInsertionRegion[],
): boolean {
	const { x, y, w, h } = region.rect;
	const formula = { origin: { x, y }, size: { width: w, height: h } };
	const numbers = regions
		.filter(
			(other) =>
				other.pageIndex === region.pageIndex &&
				other.kind === "formula_number" &&
				isSelectionInsertionRegion(other),
		)
		.map(({ rect }) => ({
			origin: { x: rect.x, y: rect.y },
			size: { width: rect.w, height: rect.h },
		}));
	let neighbours = 0;
	for (const run of geometry.runs) {
		for (const glyph of run.glyphs) {
			const rect = glyphRect(glyph);
			if (!rect || insideAnyRect(rect, [formula, ...numbers])) continue;
			const midY = rect.origin.y + rect.size.height / 2;
			const slack = rect.size.height * 0.35;
			// A tall formula box can graze the previous line. Same-line prose
			// is centered in the formula band; an equation number is not.
			if (midY < y - slack || midY > y + h + slack) continue;
			const gap = Math.max(
				x - rect.origin.x - rect.size.width,
				rect.origin.x - x - w,
				0,
			);
			if (gap <= Math.max(8, rect.size.height * 1.5) && ++neighbours >= 2)
				return true;
		}
	}
	return false;
}

type InkLine = {
	visual: Rect[];
	excluded: Rect[];
	left: number;
	right: number;
	top: number;
	bottom: number;
};

type TextColumn = { left: number; right: number; width: number };

function median(values: readonly number[]): number {
	if (!values.length) return 0;
	const sorted = values.slice().sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? (sorted[mid] ?? 0)
		: ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function looseGlyphRect(glyph: PdfGlyphSlim): Rect | null {
	const { x, y, width, height } = glyph;
	if (
		!Number.isFinite(x) ||
		!Number.isFinite(y) ||
		!isFinitePositive(width) ||
		!isFinitePositive(height)
	)
		return null;
	return { origin: { x, y }, size: { width, height } };
}

/** Cover both the tight ink center and the loose glyph center. */
function centerSpan(rects: readonly Rect[]): Rect | null {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const rect of rects) {
		const x = rect.origin.x + rect.size.width / 2;
		const y = rect.origin.y + rect.size.height / 2;
		minX = Math.min(minX, x);
		minY = Math.min(minY, y);
		maxX = Math.max(maxX, x);
		maxY = Math.max(maxY, y);
	}
	if (!Number.isFinite(minX)) return null;
	return {
		origin: { x: minX - 0.01, y: minY - 0.01 },
		size: { width: maxX - minX + 0.02, height: maxY - minY + 0.02 },
	};
}

/**
 * A column gutter or the space before an equation number is wider than a word
 * space, so same-baseline columns stay separate. Points.
 */
export const COLUMN_GAP = 24;

function inkLines(geometry: PdfPageGeometry): InkLine[] {
	const glyphs: { visual: Rect; exclusion: Rect }[] = [];
	for (const run of geometry.runs) {
		for (const glyph of run.glyphs) {
			if (glyph.flags === GLYPH_FLAG_SPACE || glyph.flags === GLYPH_FLAG_EMPTY)
				continue;
			const visual = glyphRect(glyph);
			const loose = looseGlyphRect(glyph);
			const exclusion = centerSpan(
				[visual, loose].filter((rect): rect is Rect => rect != null),
			);
			if (!visual || !exclusion) continue;
			glyphs.push({ visual, exclusion });
		}
	}
	return groupReadingLines(glyphs, (glyph) => ({
		x: glyph.visual.origin.x,
		y: glyph.visual.origin.y,
		width: glyph.visual.size.width,
		height: glyph.visual.size.height,
	})).flatMap((line) => {
		const ordered = line.items
			.slice()
			.sort(
				(a, b) =>
					a.visual.origin.x - b.visual.origin.x ||
					a.visual.origin.y - b.visual.origin.y,
			);
		const groups: (typeof ordered)[] = [];
		for (const item of ordered) {
			const group = groups.at(-1);
			const previous = group?.at(-1);
			const gap = previous
				? item.visual.origin.x -
					(previous.visual.origin.x + previous.visual.size.width)
				: 0;
			if (!group || gap >= COLUMN_GAP) groups.push([item]);
			else group.push(item);
		}
		return groups.map((group) => {
			const union = unionRectsAll(group.map((item) => item.visual));
			return {
				visual: group.map((item) => item.visual),
				excluded: group.map((item) => item.exclusion),
				left: union?.origin.x ?? 0,
				right: (union?.origin.x ?? 0) + (union?.size.width ?? 0),
				top: union?.origin.y ?? line.top,
				bottom:
					(union?.origin.y ?? line.top) +
					(union?.size.height ?? line.bottom - line.top),
			};
		});
	});
}

function largestGap(rects: readonly Rect[]): number {
	const ordered = rects
		.slice()
		.sort((a, b) => a.origin.x - b.origin.x || a.origin.y - b.origin.y);
	let gap = 0;
	for (let index = 1; index < ordered.length; index++) {
		const previous = ordered[index - 1];
		const current = ordered[index];
		if (!previous || !current) continue;
		gap = Math.max(
			gap,
			current.origin.x - (previous.origin.x + previous.size.width),
		);
	}
	return gap;
}

function textColumns(lines: readonly InkLine[], typical: number): TextColumn[] {
	const gapCut = Math.max(16, typical * 0.045);
	const body = lines.filter((line) => {
		const width = line.right - line.left;
		return (
			line.visual.length >= 8 &&
			width >= typical * 0.75 &&
			width <= typical * 1.2 &&
			largestGap(line.visual) < gapCut
		);
	});
	if (body.length < 2) return [];
	const ordered = body.slice().sort((a, b) => a.left - b.left);
	const groups: InkLine[][] = [];
	for (const line of ordered) {
		const group = groups.at(-1);
		const anchor = group ? median(group.map((item) => item.left)) : 0;
		if (!group || line.left - anchor > typical * 0.45) groups.push([line]);
		else group.push(line);
	}
	return groups.map((group) => {
		const left = median(group.map((line) => line.left));
		const right = median(group.map((line) => line.right));
		return { left, right, width: Math.max(0, right - left) };
	});
}

function columnFor(
	line: InkLine,
	columns: readonly TextColumn[],
): TextColumn | null {
	const center = (line.left + line.right) / 2;
	let best: TextColumn | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const column of columns) {
		if (center < column.left - 12 || center > column.right + 12) continue;
		const distance = Math.abs(center - (column.left + column.right) / 2);
		if (distance < bestDistance) {
			best = column;
			bestDistance = distance;
		}
	}
	return best;
}

function expandLine(line: InkLine, extra: InkLine) {
	line.visual.push(...extra.visual);
	line.excluded.push(...extra.excluded);
	line.left = Math.min(line.left, extra.left);
	line.right = Math.max(line.right, extra.right);
	line.top = Math.min(line.top, extra.top);
	line.bottom = Math.max(line.bottom, extra.bottom);
}

/** Pull a detached right-margin equation number back onto its formula line. */
function joinRightNumbers(
	lines: readonly InkLine[],
	columns: readonly TextColumn[],
	gapCut: number,
): InkLine[] {
	const consumed = new Set<InkLine>();
	for (const line of lines) {
		const column = columnFor(line, columns);
		if (!column) continue;
		const width = line.right - line.left;
		if (
			line.visual.length > 8 ||
			width > Math.max(42, column.width * 0.12) ||
			column.right - line.right > Math.max(22, column.width * 0.07)
		)
			continue;
		const mid = (line.top + line.bottom) / 2;
		let host: InkLine | null = null;
		let best = Number.POSITIVE_INFINITY;
		for (const other of lines) {
			if (other === line || consumed.has(other)) continue;
			const otherMid = (other.top + other.bottom) / 2;
			const vertical = Math.abs(mid - otherMid);
			if (vertical > 8) continue;
			const gap = line.left - other.right;
			if (gap < gapCut || gap > column.width * 0.75) continue;
			if (vertical < best) {
				host = other;
				best = vertical;
			}
		}
		if (!host) continue;
		expandLine(host, line);
		consumed.add(line);
	}
	return lines.filter((line) => !consumed.has(line));
}

/** Keep superscripts and subscripts with the formula line that owns them. */
function attachScripts(lines: readonly InkLine[]): InkLine[] {
	const consumed = new Set<InkLine>();
	for (const line of lines) {
		if (line.visual.length > 4 || line.right - line.left > 36) continue;
		const mid = (line.top + line.bottom) / 2;
		const center = (line.left + line.right) / 2;
		let host: InkLine | null = null;
		let best = Number.POSITIVE_INFINITY;
		for (const other of lines) {
			if (other === line || consumed.has(other)) continue;
			if (other.visual.length <= line.visual.length) continue;
			if (center < other.left - 4 || center > other.right + 4) continue;
			const distance = Math.abs(mid - (other.top + other.bottom) / 2);
			if (distance > Math.max(12, (other.bottom - other.top) * 0.9)) continue;
			if (distance < best) {
				host = other;
				best = distance;
			}
		}
		if (!host) continue;
		expandLine(host, line);
		consumed.add(line);
	}
	return lines.filter((line) => !consumed.has(line));
}

function hasScripts(rects: readonly Rect[]): boolean {
	const heights = rects
		.map((rect) => rect.size.height)
		.filter((height) => height > 0);
	const typical = median(heights);
	if (!(typical > 0)) return false;
	const mid = median(rects.map((rect) => rect.origin.y + rect.size.height / 2));
	return rects.some((rect) => {
		const center = rect.origin.y + rect.size.height / 2;
		return (
			rect.size.height < typical * 0.75 &&
			Math.abs(center - mid) > typical * 0.12
		);
	});
}

function segments(rects: readonly Rect[], minGap: number): Rect[][] {
	const ordered = rects
		.slice()
		.sort((a, b) => a.origin.x - b.origin.x || a.origin.y - b.origin.y);
	const groups: Rect[][] = [];
	for (const rect of ordered) {
		const group = groups.at(-1);
		const previous = group?.at(-1);
		if (
			!group ||
			!previous ||
			rect.origin.x - (previous.origin.x + previous.size.width) >= minGap
		)
			groups.push([rect]);
		else group.push(rect);
	}
	return groups;
}

/**
 * Descenders and commas fall onto their own baseline. That fragment still
 * sits inside the prose line above it; a display equation does not.
 */
function sitsInsideProseLine(
	line: InkLine,
	lines: readonly InkLine[],
	column: TextColumn,
): boolean {
	const mid = (line.top + line.bottom) / 2;
	const width = line.right - line.left;
	for (const other of lines) {
		if (other === line) continue;
		const otherWidth = other.right - other.left;
		if (otherWidth < width + 24) continue;
		const otherMid = (other.top + other.bottom) / 2;
		if (Math.abs(mid - otherMid) > 6) continue;
		const center = (other.left + other.right) / 2;
		if (center < column.left - 12 || center > column.right + 12) continue;
		const overlap =
			Math.min(line.right, other.right) - Math.max(line.left, other.left);
		if (overlap > width * 0.5) return true;
	}
	return false;
}

/** Other ink on this baseline, inside the same column. */
function baselineNeighbours(
	line: InkLine,
	lines: readonly InkLine[],
	column: TextColumn,
): { left: boolean; right: boolean } {
	let left = false;
	let right = false;
	const mid = (line.top + line.bottom) / 2;
	for (const other of lines) {
		if (other === line) continue;
		const otherMid = (other.top + other.bottom) / 2;
		if (Math.abs(mid - otherMid) > 8) continue;
		const center = (other.left + other.right) / 2;
		if (center < column.left - 12 || center > column.right + 12) continue;
		if (other.right <= line.left + 4) left = true;
		if (other.left >= line.right - 4) right = true;
	}
	return { left, right };
}

function isDisplayFormulaLine(
	line: InkLine,
	column: TextColumn,
	gapCut: number,
	lines: readonly InkLine[],
): boolean {
	const neighbours = baselineNeighbours(line, lines, column);
	// A word between two parts of the same sentence is not an equation.
	if (neighbours.left && neighbours.right) return false;
	// The same sentence's descenders are not an equation either.
	if (sitsInsideProseLine(line, lines, column)) return false;
	const parts = segments(line.visual, gapCut);
	const number = parts.length >= 2 ? parts.at(-1) : undefined;
	const numberBox = number ? unionRectsAll(number) : null;
	const content = parts.slice(0, -1).flat();
	const contentBox = unionRectsAll(content);
	if (
		number &&
		numberBox &&
		contentBox &&
		number.length <= 8 &&
		numberBox.size.width <= Math.max(42, column.width * 0.12) &&
		column.right - (numberBox.origin.x + numberBox.size.width) <=
			Math.max(22, column.width * 0.07) &&
		contentBox.size.width <= column.width * 0.8 &&
		!neighbours.left &&
		(contentBox.origin.x - column.left >= Math.max(16, column.width * 0.06) ||
			hasScripts(content))
	)
		return true;
	const width = line.right - line.left;
	const leftInset = line.left - column.left;
	const rightInset = column.right - line.right;
	return (
		leftInset >= Math.max(28, column.width * 0.12) &&
		rightInset >= Math.max(28, column.width * 0.12) &&
		width <= column.width * 0.72 &&
		hasScripts(line.visual)
	);
}

const displayFormulaRectCache = new WeakMap<PdfPageGeometry, Rect[]>();

/**
 * Display equations are centered or separated from a right-margin number.
 * Layout analysis misses some of them; the glyph gaps still identify the line.
 * Page geometry is stable, and this runs on every drag move for every mounted
 * page, so the line scan is cached.
 */
function displayFormulaExclusionRects(geometry: PdfPageGeometry): Rect[] {
	const cached = displayFormulaRectCache.get(geometry);
	if (cached) return cached;
	const rects = findDisplayFormulaExclusionRects(geometry);
	displayFormulaRectCache.set(geometry, rects);
	return rects;
}

/** True when this call did the line scan. Page geometry is stable, so repeat calls are free. */
export function warmDisplayFormulaExclusions(
	geometry: PdfPageGeometry,
): boolean {
	if (displayFormulaRectCache.has(geometry)) return false;
	displayFormulaExclusionRects(geometry);
	return true;
}

type PreparedPage = {
	/** Ink lines, with equation numbers and scripts joined to their line. */
	lines: InkLine[];
	columns: TextColumn[];
	/** The lines that are display equations. */
	formulas: Set<InkLine>;
	/** Equation numbers, taken before they join the line beside them. */
	numbers: Rect[];
};

function preparePage(geometry: PdfPageGeometry): PreparedPage | null {
	const lines = inkLines(geometry);
	const typical = median(
		lines.map((line) => line.right - line.left).filter((width) => width > 40),
	);
	if (typical < 80) return null;
	const columns = textColumns(lines, typical);
	if (!columns.length) return null;
	const gapCut = Math.max(16, typical * 0.045);
	const numbers = lines.flatMap((line) =>
		isFlushNumber(line, lines) ? (unionRectsAll(line.visual) ?? []) : [],
	);
	const prepared = joinRightNumbers(attachScripts(lines), columns, gapCut);
	const formulas = prepared.filter((line) => {
		const column = columnFor(line, columns);
		return column && isDisplayFormulaLine(line, column, gapCut, prepared);
	});
	return { lines: prepared, columns, formulas: new Set(formulas), numbers };
}

function findDisplayFormulaExclusionRects(geometry: PdfPageGeometry): Rect[] {
	return [...(preparePage(geometry)?.formulas ?? [])].flatMap((line) => {
		const rect = unionRectsAll(line.excluded);
		return rect ? [rect] : [];
	});
}

export type DisplayFormulaScan = {
	/** Whole display formulas: the detected line with its stacked parts. */
	formulas: Rect[];
	/** Lines of running text. Other ink next to a formula belongs to it. */
	text: Rect[];
	/** Short ink at the right margin: "(12)", but also stray descenders. */
	numbers: Rect[];
};

/** Fractions and limits sit this close to the line that carries them. Points. */
const STACKED_GAP = 3.5;

/** Space between two boxes on each axis. Zero where they overlap. */
function gapBetween(a: Rect, b: Rect): { x: number; y: number } {
	const gap = (start: number, size: number, other: number, otherSize: number) =>
		Math.max(0, other - (start + size), start - (other + otherSize));
	return {
		x: gap(a.origin.x, a.size.width, b.origin.x, b.size.width),
		y: gap(a.origin.y, a.size.height, b.origin.y, b.size.height),
	};
}

/** Running text starts at the column edge or fills most of the column. */
function isProseLine(line: InkLine, column: TextColumn): boolean {
	return (
		line.left - column.left <= 6 || line.right - line.left >= column.width * 0.6
	);
}

/** Short, and flush with the right edge of the text, such as "(12)". */
function isFlushNumber(line: InkLine, lines: readonly InkLine[]): boolean {
	return (
		line.visual.length <= 8 &&
		line.right - line.left <= 42 &&
		lines.filter(
			(other) =>
				other.right - other.left >= 80 &&
				Math.abs(other.right - line.right) <= 4,
		).length >= 3
	);
}

const displayFormulaScanCache = new WeakMap<
	PdfPageGeometry,
	DisplayFormulaScan
>();

/**
 * Display equations as whole boxes. {@link displayFormulaExclusionRects} only
 * covers the line that identifies an equation; its numerators, denominators and
 * limits are lines of their own.
 */
export function scanDisplayFormulas(
	geometry: PdfPageGeometry,
): DisplayFormulaScan {
	const cached = displayFormulaScanCache.get(geometry);
	if (cached) return cached;
	const scan = findDisplayFormulas(geometry);
	displayFormulaScanCache.set(geometry, scan);
	return scan;
}

function findDisplayFormulas(geometry: PdfPageGeometry): DisplayFormulaScan {
	const page = preparePage(geometry);
	if (!page) return { formulas: [], text: [], numbers: [] };
	const loose = new Map<TextColumn, InkLine[]>();
	const text: InkLine[] = [];
	for (const line of page.lines) {
		const column = columnFor(line, page.columns);
		if (!column || page.formulas.has(line)) continue;
		if (isProseLine(line, column)) text.push(line);
		else loose.set(column, [...(loose.get(column) ?? []), line]);
	}
	const formulas: Rect[] = [];
	for (const [column, lines] of loose) {
		// Descenders and commas of running text form a line of their own.
		const [descenders, stacked] = [true, false].map((inside) =>
			lines.filter(
				(line) => sitsInsideProseLine(line, text, column) === inside,
			),
		);
		text.push(...descenders);
		loose.set(column, stacked);
	}
	for (const seed of page.formulas) {
		let box = unionRectsAll(seed.visual);
		const column = columnFor(seed, page.columns);
		if (!box || !column) continue;
		let rest = (loose.get(column) ?? []).flatMap((line) => line.visual);
		for (let size = -1; size !== rest.length; ) {
			size = rest.length;
			rest = rest.filter((ink) => {
				const gap = gapBetween(box as Rect, ink);
				if (gap.y > STACKED_GAP || gap.x >= COLUMN_GAP) return true;
				box = unionRects(box as Rect, ink);
				return false;
			});
		}
		formulas.push(box);
	}
	return {
		formulas,
		text: text.flatMap((line) => unionRectsAll(line.visual) ?? []),
		numbers: page.numbers,
	};
}

function pushPageRect(map: Map<number, Rect[]>, page: number, rect: Rect) {
	const list = map.get(page) ?? [];
	list.push(rect);
	map.set(page, list);
}

/** A joined equation number can reach past the box, so only its height decides. */
function isLineOf(line: Rect, box: Rect): boolean {
	const y = line.origin.y + line.size.height / 2;
	return (
		gapBetween(line, box).x === 0 &&
		y >= box.origin.y &&
		y <= box.origin.y + box.size.height
	);
}

/** The equation a number stands beside: the closest one on its left, if any. */
function numberedFormula(number: Rect, formulas: readonly Rect[]): Rect[] {
	const y = number.origin.y + number.size.height / 2;
	const level = formulas.filter(
		({ origin, size }) => y >= origin.y && y <= origin.y + size.height,
	);
	const before = level.filter((box) => box.origin.x < number.origin.x);
	const beside = before.length ? before : level;
	const closest = Math.min(...beside.map((box) => gapBetween(box, number).x));
	return beside.filter((box) => gapBetween(box, number).x === closest);
}

/** Body-to-body selections skip detected insertions; explicit selections keep them. */
export function selectionInsertionExclusions(
	geometry: Readonly<Record<number, PdfPageGeometry>>,
	selection: SelectionRangeX | null,
	regions: readonly SelectionInsertionRegion[],
	startPageIndex?: number | null,
	formulaLines: "scan" | "cached" = "scan",
	startCharIndex?: number | null,
): ReadonlyMap<number, readonly Rect[]> {
	const formulas = new Map<number, Rect[]>();
	const others = new Map<number, Rect[]>();
	const scanned = new Set<number>();
	const layoutFormulas = new Map<number, Rect[]>();
	const layoutNumbers = new Map<number, Rect[]>();
	if (!selection) return formulas;
	const ordered = orderedSelection(selection);
	const samePage = ordered.start.page === ordered.end.page;
	for (const region of regions) {
		if (
			region.pageIndex < ordered.start.page ||
			region.pageIndex > ordered.end.page
		)
			continue;
		if (!isSelectionInsertionRegion(region)) continue;
		// Same-page drags still include tables, captions and headings. A display
		// formula between body lines is skipped on one page as well.
		if (
			samePage &&
			region.kind !== "formula" &&
			region.kind !== "formula_number"
		)
			continue;
		if (isInlineSelectionFormula(region, geometry[region.pageIndex], regions))
			continue;
		const { x, y, w, h } = region.rect;
		// Detector boxes can stop just before a table's coloured superscripts.
		const pad = region.kind === "table" ? 2 : 0;
		const rect = {
			origin: { x: x - pad, y: y - pad },
			size: { width: w + 2 * pad, height: h + 2 * pad },
		};
		const target =
			region.kind === "formula" || region.kind === "formula_number"
				? formulas
				: others;
		pushPageRect(target, region.pageIndex, rect);
		if (region.kind === "formula")
			pushPageRect(layoutFormulas, region.pageIndex, rect);
		if (region.kind === "formula_number")
			pushPageRect(layoutNumbers, region.pageIndex, rect);
	}
	for (let page = ordered.start.page; page <= ordered.end.page; page++) {
		const pageGeometry = geometry[page];
		if (!pageGeometry) continue;
		const detected =
			formulaLines === "cached"
				? displayFormulaRectCache.get(pageGeometry)
				: displayFormulaExclusionRects(pageGeometry);
		if (!detected?.length) continue;
		scanned.add(page);
		for (const rect of detected) pushPageRect(formulas, page, rect);
	}
	// A drag that starts in a table or caption is deliberate, so every crossed
	// insertion comes back. A press inside a formula keeps only that formula:
	// another display equation between the two ends stays skipped. Releasing
	// over a caption must not re-select every table crossed from the body.
	const origin = selectionPressPointer(
		selection,
		startPageIndex,
		startCharIndex,
	);
	const rect = glyphAt(geometry[origin.page], origin.index);
	if (rect && insideAnyRect(rect, others.get(origin.page) ?? [])) {
		return new Map();
	}
	if (rect) {
		const pageFormulas = formulas.get(origin.page);
		if (pageFormulas?.length) {
			// Layout and the scan box the same equation differently, and the scan
			// only boxes one line of it. A press on its denominator or its number
			// can miss some of these boxes and still be in the equation.
			const inPage = layoutFormulas.get(origin.page) ?? [];
			const whole = [
				...inPage,
				...(scanned.has(origin.page)
					? scanDisplayFormulas(geometry[origin.page]).formulas
					: []),
			].filter((box) => insideAnyRect(rect, [box]));
			for (const number of layoutNumbers.get(origin.page) ?? []) {
				if (insideAnyRect(rect, [number]))
					whole.push(...numberedFormula(number, inPage));
			}
			const pressed = pageFormulas.filter((line) =>
				whole.some((box) => isLineOf(line, box)),
			);
			const kept = pageFormulas.filter(
				(box) => !insideAnyRect(rect, [box]) && !pressed.includes(box),
			);
			if (kept.length) formulas.set(origin.page, kept);
			else formulas.delete(origin.page);
		}
	}
	const insertions = new Map<number, Rect[]>();
	for (const [page, rects] of others) insertions.set(page, rects.slice());
	for (const [page, rects] of formulas) {
		const list = insertions.get(page) ?? [];
		list.push(...rects);
		insertions.set(page, list);
	}
	return insertions;
}

/** Preserve an explicitly selected caption/margin at the gesture's actual origin. */
export function selectionTextExclusionsForPage(
	rects: readonly Rect[],
	geometry: Readonly<Record<number, PdfPageGeometry>>,
	selection: SelectionRangeX | null,
	pageIndex: number,
	startPageIndex?: number | null,
): readonly Rect[] {
	if (!selection) return rects;
	const origin =
		startPageIndex === selection.end.page ? selection.end : selection.start;
	if (origin.page !== pageIndex) return rects;
	const run = geometry[pageIndex]?.runs.find(
		(run) =>
			origin.index >= run.charStart &&
			origin.index < run.charStart + run.glyphs.length,
	);
	const glyph = run?.glyphs[origin.index - run.charStart];
	const rect = glyph && glyphRect(glyph);
	return rect ? rects.filter((box) => !insideAnyRect(rect, [box])) : rects;
}

/** Keep PDFium character indexes aligned while skipping excluded glyphs. */
export function selectionTextSlices(
	geometry: PdfPageGeometry,
	start: number,
	count: number,
	excluded: readonly Rect[],
): { start: number; count: number }[] {
	const omitted = new Set<number>();
	for (const run of geometry.runs) {
		for (let i = 0; i < run.glyphs.length; i++) {
			const glyph = run.glyphs[i];
			const rect = {
				origin: { x: glyph.x, y: glyph.y },
				size: { width: glyph.width, height: glyph.height },
			};
			if (insideAnyRect(rect, excluded)) omitted.add(run.charStart + i);
		}
	}
	const slices: { start: number; count: number }[] = [];
	for (let index = start; index < start + count; index++) {
		if (omitted.has(index)) continue;
		const previous = slices.at(-1);
		if (previous && previous.start + previous.count === index) previous.count++;
		else slices.push({ start: index, count: 1 });
	}
	return slices;
}

/**
 * Rebuild the visible selection from PDFium's tight glyph boxes. EmbedPDF's
 * default renderer uses loose character boxes, which can include full leading
 * and oversized whitespace rectangles. Tight boxes keep the tint on the ink,
 * while line-aware merging preserves a continuous highlight across words.
 */
export function buildTightSelectionRects(
	geometry: PdfPageGeometry | undefined,
	selection: SelectionRangeX | null,
	pageIndex: number,
	excludedMarginRects: readonly Rect[] = [],
): Rect[] {
	if (!geometry || !selection) return [];

	const ordered = orderedSelection(selection);
	if (pageIndex < ordered.start.page || pageIndex > ordered.end.page) return [];

	const firstRun = geometry.runs[0];
	const lastRun = geometry.runs.at(-1);
	if (!firstRun || !lastRun) return [];

	const pageStart = firstRun.charStart;
	const pageEnd = lastRun.charStart + lastRun.glyphs.length - 1;
	const selectionStart =
		pageIndex === ordered.start.page ? ordered.start.index : pageStart;
	const selectionEnd =
		pageIndex === ordered.end.page ? ordered.end.index : pageEnd;

	const excluded = excludedMarginRects;
	const fragments = geometry.runs.flatMap((run) =>
		selectedRunFragments(run, selectionStart, selectionEnd, excluded),
	);
	return mergeLineFragments(fragments, excluded);
}

export function tightenFormattedSelection(
	pages: FormattedSelection[],
	geometry: Record<number, PdfPageGeometry> | undefined,
	selection: SelectionRangeX | null,
	excludedMargins?: ReadonlyMap<number, readonly Rect[]>,
): FormattedSelection[] {
	if (!geometry || !selection) return pages;

	return pages.flatMap((page) => {
		const excluded = excludedMargins?.get(page.pageIndex) ?? [];
		const tightRects = buildTightSelectionRects(
			geometry[page.pageIndex],
			selection,
			page.pageIndex,
			excluded,
		);
		if (!tightRects.length && excluded.length) return [];
		if (!tightRects.length) return page;

		const rect = unionRectsAll(tightRects) ?? page.rect;
		return {
			...page,
			rect,
			segmentRects: tightRects,
		};
	});
}
