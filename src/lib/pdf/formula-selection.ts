/**
 * Find the display formulas in a PDF text selection.
 *
 * The text layer flattens fractions and limits, so a formula is better quoted
 * as the provider's LaTeX, or as a crop when there is none. A drag easily runs
 * past an equation into the next line; that prose stays text beside it.
 */
import type {
	PageTextSlice,
	PdfGlyphSlim,
	PdfPageGeometry,
	Rect,
	Size,
} from "@embedpdf/models";
import type { FormulaPassage } from "@/lib/agent/formula-passage";
import { cleanPdfText } from "@/lib/core/pdf-text";
import {
	displayMathMarkdown,
	formulaTexFromText,
	quoteMathHtml,
} from "@/lib/math/quote-math";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import { LAYOUT_SIDEBAR_MIN_SCORE } from "@/lib/pdf/layout/constants";
import { isInlineFormulaLabel } from "@/lib/pdf/layout/labels";
import type { PdfLayoutRegion } from "@/lib/pdf/layout/types";
import { unionNormalizedRegions } from "@/lib/pdf/region";
import { selectionGlyphInkRect } from "@/lib/pdf/selection-appearance";

/** From this share of the selected area on, the selection is just formulas. */
const FORMULA_ONLY_COVERAGE = 0.8;
/** Beside prose, a formula counts once this much of its width is selected. */
const MIN_FORMULA_WIDTH = 0.5;
/** Two boxes sharing this much of the smaller one describe one formula. */
const DUPLICATE_OVERLAP = 0.6;
/** Glyph boxes reach slightly past a detector box. PDF points. */
const EDGE_TOLERANCE = 3;
const EDGE_TOLERANCE_FALLBACK = 0.004;

export type FormulaPart = {
	kind: "text" | "formula";
	/** Characters of this part. Empty when the page's glyphs are unknown. */
	slices: PageTextSlice[];
	/** TeX bodies of a formula, when the layout provider returned them. */
	latex?: string[];
};

export type FormulaSelection = {
	/** Every selected formula, whole, normalized to the page. */
	bbox: PdfAskNormalizedRect;
	/** The selection in reading order, with at least one formula. */
	parts: FormulaPart[];
};

type FormulaRegion = Pick<
	PdfLayoutRegion,
	"pageIndex" | "kind" | "label" | "score" | "bbox" | "text"
>;

type FormulaBox = { bbox: PdfAskNormalizedRect; tex: string[] | null };

function area(rect: PdfAskNormalizedRect): number {
	return Math.max(0, rect.w) * Math.max(0, rect.h);
}

function overlap(a: PdfAskNormalizedRect, b: PdfAskNormalizedRect): number {
	const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
	const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
	return w > 0 && h > 0 ? w * h : 0;
}

function normalizedRect(
	{ origin, size }: Rect,
	{ width, height }: Size,
): PdfAskNormalizedRect {
	return {
		x: origin.x / width,
		y: origin.y / height,
		w: size.width / width,
		h: size.height / height,
	};
}

function layoutFormulaBoxes(regions: readonly FormulaRegion[]): FormulaBox[] {
	const found = regions
		.filter(
			(region) =>
				region.kind === "formula" && !isInlineFormulaLabel(region.label),
		)
		.map((region) => {
			const tex = formulaTexFromText(region.text);
			return {
				bbox: region.bbox,
				score: region.score,
				// OCR can return TeX that does not parse. A crop serves better.
				tex: tex?.every((body) => quoteMathHtml(body, true)) ? tex : null,
			};
		})
		.sort(
			(a, b) =>
				Number(b.tex !== null) - Number(a.tex !== null) ||
				b.score - a.score ||
				area(b.bbox) - area(a.bbox),
		);
	// Raw detections keep several boxes for one formula.
	const kept: FormulaBox[] = [];
	for (const box of found) {
		const duplicate = kept.some(
			(other) =>
				overlap(box.bbox, other.bbox) >=
				DUPLICATE_OVERLAP * Math.min(area(box.bbox), area(other.bbox)),
		);
		if (!duplicate) kept.push(box);
	}
	return kept;
}

function detectedFormulaBoxes(
	rects: readonly Rect[],
	pageSize: Size | null | undefined,
): FormulaBox[] {
	if (!pageSize || pageSize.width <= 0 || pageSize.height <= 0) return [];
	return rects.map((rect) => ({
		bbox: normalizedRect(rect, pageSize),
		tex: null,
	}));
}

function byReadingOrder(a: FormulaBox, b: FormulaBox): number {
	const shared =
		Math.min(a.bbox.y + a.bbox.h, b.bbox.y + b.bbox.h) -
		Math.max(a.bbox.y, b.bbox.y);
	return shared > Math.min(a.bbox.h, b.bbox.h) / 2
		? a.bbox.x - b.bbox.x
		: a.bbox.y - b.bbox.y;
}

type SelectedChar = {
	pageIndex: number;
	index: number;
	/** Null for spaces and line breaks. */
	ink: PdfAskNormalizedRect | null;
};

function selectedChars(
	textSlices: readonly PageTextSlice[],
	geometry: PdfPageGeometry,
	pageSize: Size,
): SelectedChar[] {
	const glyphs: (PdfGlyphSlim | undefined)[] = [];
	for (const run of geometry.runs) {
		for (const [i, glyph] of run.glyphs.entries()) {
			glyphs[run.charStart + i] = glyph;
		}
	}
	return textSlices.flatMap(({ pageIndex, charIndex, charCount }) =>
		Array.from({ length: charCount }, (_, i) => {
			const glyph = glyphs[charIndex + i];
			const rect = glyph && selectionGlyphInkRect(glyph);
			return {
				pageIndex,
				index: charIndex + i,
				ink: rect ? normalizedRect(rect, pageSize) : null,
			};
		}),
	);
}

/** Whether a glyph's centre lies in a box, give or take the padding. */
function holds(
	{ bbox }: { bbox: PdfAskNormalizedRect },
	ink: PdfAskNormalizedRect,
	padX: number,
	padY: number,
): boolean {
	const x = ink.x + ink.w / 2;
	const y = ink.y + ink.h / 2;
	return (
		x >= bbox.x - padX &&
		x <= bbox.x + bbox.w + padX &&
		y >= bbox.y - padY &&
		y <= bbox.y + bbox.h + padY
	);
}

/** Share of a formula's width that the selected glyphs span. */
function selectedWidth(
	box: FormulaBox,
	chars: readonly SelectedChar[],
	padX: number,
	padY: number,
): number {
	const inside = chars.flatMap(({ ink }) =>
		ink && holds(box, ink, padX, padY) ? [ink] : [],
	);
	return (unionNormalizedRegions(inside)?.w ?? 0) / box.bbox.w;
}

/**
 * Sort the selected characters into formulas and the prose between them.
 * Equation numbers belong to neither.
 */
function splitSelection(
	chars: readonly SelectedChar[],
	formulas: readonly FormulaBox[],
	numbers: readonly { bbox: PdfAskNormalizedRect }[],
	padX: number,
	padY: number,
): FormulaPart[] {
	const parts: FormulaPart[] = [];
	// PDFium can emit a formula's brackets out of order. All its characters go
	// to one part, placed where the first of them appeared.
	const formulaParts = new Map<FormulaBox, FormulaPart>();
	let current: FormulaPart | undefined;
	for (const { pageIndex, index, ink } of chars) {
		// Spaces and line breaks stay with whatever they follow.
		if (ink) {
			const formula = formulas.find((box) => holds(box, ink, padX, padY));
			if (formula) {
				current = formulaParts.get(formula);
				if (!current) {
					current = {
						kind: "formula",
						slices: [],
						latex: formula.tex ?? undefined,
					};
					formulaParts.set(formula, current);
					parts.push(current);
				}
			} else if (numbers.some((box) => holds(box, ink, padX, padY))) {
				continue;
			} else if (current?.kind !== "text") {
				current = { kind: "text", slices: [] };
				parts.push(current);
			}
		}
		if (!current) continue;
		const last = current.slices.at(-1);
		if (last && last.charIndex + last.charCount === index) last.charCount++;
		else current.slices.push({ pageIndex, charIndex: index, charCount: 1 });
	}
	return parts;
}

/**
 * Match selected ink against the page's display formulas. Part of a formula
 * resolves to the whole one. Returns null when the selection holds no formula,
 * or only grazes one.
 */
export function resolveFormulaSelection({
	page,
	rects,
	rawRegions,
	detectedRects,
	pageSize,
	geometry,
	textSlices,
}: {
	/** 1-based page number, as on a PDF anchor. */
	page: number;
	/** Selected ink, normalized to the page. */
	rects: readonly PdfAskNormalizedRect[];
	/**
	 * Pre-merge detections. The merged list drops unnumbered formulas and the
	 * text of the ones it joins.
	 */
	rawRegions: readonly FormulaRegion[];
	/** Display equations found from glyph geometry alone, in page points. */
	detectedRects?: readonly Rect[];
	pageSize?: Size | null;
	/** Glyphs of the page. Without them, prose cannot be told apart. */
	geometry?: PdfPageGeometry;
	/** The selected characters on this page. */
	textSlices?: readonly PageTextSlice[];
}): FormulaSelection | null {
	const regions = rawRegions.filter(
		(region) =>
			region.pageIndex === page - 1 && region.score >= LAYOUT_SIDEBAR_MIN_SCORE,
	);
	const numbers = regions.filter((region) => region.kind === "formula_number");
	// "(3)" at the margin says nothing about what the reader selected.
	const selected = rects.filter(
		(rect) =>
			area(rect) > 0 &&
			!numbers.some((number) => overlap(rect, number.bbox) >= area(rect) / 2),
	);
	const total = selected.reduce((sum, rect) => sum + area(rect), 0);
	if (total <= 0) return null;

	const padX = pageSize?.width
		? EDGE_TOLERANCE / pageSize.width
		: EDGE_TOLERANCE_FALLBACK;
	const padY = pageSize?.height
		? EDGE_TOLERANCE / pageSize.height
		: EDGE_TOLERANCE_FALLBACK;
	const match = (boxes: readonly FormulaBox[]) => {
		const hits = new Map<FormulaBox, PdfAskNormalizedRect[]>();
		let covered = 0;
		for (const rect of selected) {
			let best: FormulaBox | null = null;
			let bestArea = 0;
			let rectCovered = 0;
			for (const box of boxes) {
				const { x, y, w, h } = box.bbox;
				const shared = overlap(rect, {
					x: x - padX,
					y: y - padY,
					w: w + 2 * padX,
					h: h + 2 * padY,
				});
				rectCovered += shared;
				if (shared > bestArea) {
					best = box;
					bestArea = shared;
				}
			}
			covered += Math.min(area(rect), rectCovered);
			if (best && bestArea >= area(rect) / 2) {
				hits.set(best, [...(hits.get(best) ?? []), rect]);
			}
		}
		return { hits, coverage: covered / total };
	};

	let { hits, coverage } = match(layoutFormulaBoxes(regions));
	// Without layout data, or where it missed the equation, fall back to the
	// glyph geometry that already keeps display lines out of body selections.
	if (hits.size === 0) {
		({ hits, coverage } = match(
			detectedFormulaBoxes(detectedRects ?? [], pageSize),
		));
	}
	const formulaOnly = coverage >= FORMULA_ONLY_COVERAGE;
	const chars =
		geometry && textSlices && pageSize?.width && pageSize.height
			? selectedChars(textSlices, geometry, pageSize)
			: [];
	const formulas = [...hits]
		.filter(
			([box]) =>
				formulaOnly ||
				selectedWidth(box, chars, padX, padY) >= MIN_FORMULA_WIDTH,
		)
		.sort(([a], [b]) => byReadingOrder(a, b))
		// A detector box can stop short of a limit or an operator. The ink on
		// the same lines belongs to the formula too.
		.flatMap(([box, inked]) => {
			const bbox = unionNormalizedRegions([box.bbox, ...inked]);
			return bbox ? [{ bbox, tex: box.tex }] : [];
		});
	const bbox = unionNormalizedRegions(formulas.map((formula) => formula.bbox));
	if (!bbox) return null;
	const parts = splitSelection(chars, formulas, numbers, padX, padY);
	if (parts.some((part) => part.kind === "formula")) return { bbox, parts };
	return formulaOnly
		? {
				bbox,
				parts: formulas.map(({ tex }) => ({
					kind: "formula",
					slices: [],
					latex: tex ?? undefined,
				})),
			}
		: null;
}

/** Not just the full stop, or the "(3)", that follows an equation. */
function isProse(text: string): boolean {
	return /[\p{L}\p{N}]/u.test(text) && !/^\([\p{L}\p{N}.-]{1,8}\)$/u.test(text);
}

/**
 * Turn a formula selection into what the chat shows and sends. `quote` is the
 * raw text of the whole selection. Without `quoteMarkdown`, some formula has no
 * LaTeX and needs a crop.
 */
export async function readFormulaSelection(
	selection: FormulaSelection,
	quote: string,
	readText?: (slices: PageTextSlice[]) => Promise<string[]>,
): Promise<{ passage: FormulaPassage; quoteMarkdown?: string }> {
	const { parts } = selection;
	const latex = parts.every((part) => part.kind === "text" || part.latex);
	const formulaOnly = parts.every((part) => part.kind === "formula");
	if (formulaOnly || !readText) {
		return {
			passage: { formula: cleanPdfText(quote) },
			...(latex && formulaOnly
				? {
						quoteMarkdown: displayMathMarkdown(
							parts.flatMap((part) => part.latex ?? []),
						),
					}
				: {}),
		};
	}
	const lines = await readText(parts.flatMap((part) => part.slices));
	let offset = 0;
	const read = parts
		.map((part) => {
			const own = lines.slice(offset, offset + part.slices.length);
			offset += part.slices.length;
			return {
				...part,
				text: cleanPdfText(own.join(" ").replace(/\s+/g, " ").trim()),
			};
		})
		.filter((part) => part.kind === "formula" || isProse(part.text));
	const join = (items: typeof read) =>
		items.map((item) => item.text).join(" ") || undefined;
	const first = read.findIndex((part) => part.kind === "formula");
	return {
		passage: {
			before: join(read.slice(0, first)),
			formula: join(read.filter((part) => part.kind === "formula")) ?? "",
			after: join(read.slice(first).filter((part) => part.kind === "text")),
		},
		...(latex
			? {
					quoteMarkdown: read
						.map((part) =>
							part.latex ? displayMathMarkdown(part.latex) : part.text,
						)
						.join("\n\n"),
				}
			: {}),
	};
}
