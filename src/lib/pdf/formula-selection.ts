/**
 * Find the display formulas in a PDF text selection.
 *
 * The text layer flattens fractions and limits, so a formula is better quoted
 * as the provider's LaTeX, or as a crop when there is none. A drag easily runs
 * past an equation into the next line; that prose stays text beside it.
 */
import type {
	PageTextSlice,
	PdfPageGeometry,
	Rect,
	Size,
} from "@embedpdf/models";
import type { FormulaPassage } from "@/lib/agent/formula-passage";
import { cleanPdfText, hasMathFontGlyph } from "@/lib/core/pdf-text";
import {
	displayMathMarkdown,
	formulaTexFromText,
	quoteMathHtml,
} from "@/lib/math/quote-math";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import { LAYOUT_SIDEBAR_MIN_SCORE } from "@/lib/pdf/layout/constants";
import { isInlineFormulaLabel } from "@/lib/pdf/layout/labels";
import { captionRoleFromText } from "@/lib/pdf/layout/title-text";
import type { PdfLayoutRegion } from "@/lib/pdf/layout/types";
import { unionNormalizedRegions } from "@/lib/pdf/region";
import {
	COLUMN_GAP,
	scanDisplayFormulas,
	selectionGlyphInkRect,
} from "@/lib/pdf/selection-appearance";

/** From this share of the selected area on, the selection is just formulas. */
const FORMULA_ONLY_COVERAGE = 0.8;
/** Beside prose, a formula counts once this much of its width is selected. */
const MIN_FORMULA_WIDTH = 0.5;
/** Two boxes sharing this much of the smaller one describe one formula. */
const DUPLICATE_OVERLAP = 0.6;
/** Selected ink this close above or below a formula is a part of it. PDF points. */
const CUT_OFF_GAP = 14;
/** "(1)" */
const MIN_NUMBER_LENGTH = 3;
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
	/**
	 * Characters of each formula, when only glyph geometry vouches for it. A
	 * centered caption looks the same, so its text still has to show math.
	 */
	unverified?: PageTextSlice[][];
};

type FormulaRegion = Pick<
	PdfLayoutRegion,
	"pageIndex" | "kind" | "label" | "score" | "bbox" | "text"
>;

type Box = { bbox: PdfAskNormalizedRect };
type FormulaBox = Box & { tex: string[] | null };

function area(rect: PdfAskNormalizedRect): number {
	return Math.max(0, rect.w) * Math.max(0, rect.h);
}

function intersection(
	a: PdfAskNormalizedRect,
	b: PdfAskNormalizedRect,
): PdfAskNormalizedRect {
	const x = Math.max(a.x, b.x);
	const y = Math.max(a.y, b.y);
	return {
		x,
		y,
		w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x),
		h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y),
	};
}

function overlap(a: PdfAskNormalizedRect, b: PdfAskNormalizedRect): number {
	return area(intersection(a, b));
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

/** The page's display equations and body text, from glyph geometry alone. */
function scannedBoxes(geometry: PdfPageGeometry, pageSize: Size) {
	const scan = scanDisplayFormulas(geometry);
	const boxes = (rects: readonly Rect[]) =>
		rects.map((rect) => ({ bbox: normalizedRect(rect, pageSize), tex: null }));
	return {
		formulas: boxes(scan.formulas),
		text: boxes(scan.text),
		numbers: boxes(scan.numbers),
		reach: CUT_OFF_GAP / pageSize.height,
		columnGap: COLUMN_GAP / pageSize.width,
	};
}

/**
 * Whether layout analysis says that the ink selected in a box is a caption, a
 * table or a paragraph.
 */
function isLabelledOtherwise(
	box: FormulaBox,
	selected: readonly PdfAskNormalizedRect[],
	regions: readonly FormulaRegion[],
): boolean {
	const ink = selected.map((rect) => intersection(rect, box.bbox));
	const total = ink.reduce((sum, rect) => sum + area(rect), 0);
	return (
		total > 0 &&
		regions.some(
			({ kind, bbox }) =>
				kind !== "formula" &&
				kind !== "formula_number" &&
				ink.reduce((sum, rect) => sum + overlap(rect, bbox), 0) >= total / 2,
		)
	);
}

function byReadingOrder(a: FormulaBox, b: FormulaBox): number {
	const shared =
		Math.min(a.bbox.y + a.bbox.h, b.bbox.y + b.bbox.h) -
		Math.max(a.bbox.y, b.bbox.y);
	return shared > Math.min(a.bbox.h, b.bbox.h) / 2
		? a.bbox.x - b.bbox.x
		: a.bbox.y - b.bbox.y;
}

type PageChar = {
	pageIndex: number;
	index: number;
	/** Null for spaces and line breaks. */
	ink: PdfAskNormalizedRect | null;
};

/** Every character of a page, by its index. */
function pageChars(
	pageIndex: number,
	geometry: PdfPageGeometry,
	pageSize: Size,
): PageChar[] {
	const last = geometry.runs.at(-1);
	const chars: PageChar[] = Array.from(
		{ length: last ? last.charStart + last.glyphs.length : 0 },
		(_, index) => ({ pageIndex, index, ink: null }),
	);
	for (const run of geometry.runs) {
		for (const [i, glyph] of run.glyphs.entries()) {
			const rect = selectionGlyphInkRect(glyph);
			const char = chars[run.charStart + i];
			if (rect && char) char.ink = normalizedRect(rect, pageSize);
		}
	}
	return chars;
}

/** Whether a glyph's centre lies in a box, give or take the padding. */
function holds(
	{ bbox }: Box,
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

/**
 * Whether ink is in the text column of a box. On a page with one column, most
 * lines of text over the ink reach the box as well.
 */
function sharesColumn(
	{ bbox }: Box,
	ink: PdfAskNormalizedRect,
	text: readonly Box[],
): boolean {
	const x = ink.x + ink.w / 2;
	const over = text.filter(
		(line) => x >= line.bbox.x && x <= line.bbox.x + line.bbox.w,
	);
	const reaching = over.filter(
		(line) =>
			line.bbox.x < bbox.x + bbox.w && line.bbox.x + line.bbox.w > bbox.x,
	);
	return reaching.length * 2 >= over.length;
}

/**
 * Whether selected ink outside the formulas still belongs to them: it is on
 * their lines, or right above or below without being running text. Ink of the
 * next column can be level with a formula too, but the selection only gets
 * there past other text. Else it is the far side of a full-width equation.
 */
function isCutOff(
	formulas: readonly FormulaBox[],
	chars: readonly PageChar[],
	text: readonly Box[],
	numbers: readonly Box[],
	reach: number,
	padX: number,
	padY: number,
): boolean {
	// Whether the selection touched these since it was last away from formulas.
	let formula = false;
	let nextColumn = false;
	for (const { ink } of chars) {
		if (!ink || numbers.some((box) => holds(box, ink, 0, 0))) continue;
		if (formulas.some((box) => holds(box, ink, padX, padY))) {
			formula = true;
		} else {
			const y = ink.y + ink.h / 2;
			const within = (limit: number) =>
				formulas.filter(
					({ bbox }) => Math.max(bbox.y - y, y - bbox.y - bbox.h) < limit,
				);
			if (!within(reach).length) {
				formula = false;
				nextColumn = false;
				continue;
			}
			const running = text.some((box) => holds(box, ink, 0, 0));
			const beside = within(running ? 0 : reach);
			if (beside.some((box) => sharesColumn(box, ink, text))) return true;
			if (beside.length) nextColumn = true;
		}
		if (formula && nextColumn) return true;
	}
	return false;
}

/**
 * Share of a formula's width that the selected glyphs span. A box can take in
 * the equation number and the gap before it, so only the formula's ink counts.
 */
function selectedWidth(
	box: FormulaBox,
	selected: readonly PageChar[],
	all: readonly PageChar[],
	numbers: readonly Box[],
	padX: number,
	padY: number,
): number {
	const width = (chars: readonly PageChar[]) =>
		unionNormalizedRegions(
			chars.flatMap(({ ink }) =>
				ink &&
				holds(box, ink, padX, padY) &&
				!numbers.some((number) => holds(number, ink, 0, 0))
					? [ink]
					: [],
			),
		)?.w ?? 0;
	// The tolerance can let a neighbour in, so the box stays the upper bound.
	return width(selected) / Math.min(width(all) || box.bbox.w, box.bbox.w);
}

/** Whether a word goes on from ink on its left, rather than standing alone. */
function followsText(
	start: PdfAskNormalizedRect,
	chars: readonly PageChar[],
	gap: number,
): boolean {
	return chars.some(
		({ ink }) =>
			ink &&
			ink.x + ink.w / 2 < start.x &&
			start.x - ink.x - ink.w < gap &&
			ink.y < start.y + start.h &&
			ink.y + ink.h > start.y,
	);
}

/**
 * Characters that stand alone at the right margin, as "(12)" does. The end of a
 * line of text is there too, but a descender touches the rest of its word, and
 * the year of a citation is only a space away from the name.
 */
function marginWords(
	chars: readonly PageChar[],
	numbers: readonly Box[],
	gap: number,
): Set<number> {
	const found = new Set<number>();
	let word: PageChar[] = [];
	for (const char of [...chars, null]) {
		if (char?.ink) {
			word.push(char);
			continue;
		}
		const inMargin = ({ ink }: PageChar) =>
			ink && numbers.some((number) => holds(number, ink, 0, 0));
		const start = word[0]?.ink;
		if (
			start &&
			word.length >= MIN_NUMBER_LENGTH &&
			word.every(inMargin) &&
			!followsText(start, chars, gap)
		)
			for (const { index } of word) found.add(index);
		word = [];
	}
	return found;
}

/**
 * Sort the selected characters into formulas and the prose between them.
 * Equation numbers belong to neither.
 */
function splitSelection(
	chars: readonly PageChar[],
	formulas: readonly FormulaBox[],
	numbers: readonly Box[],
	padX: number,
	padY: number,
	/** Characters that may be a number. They get their own part, to be read. */
	apart: ReadonlySet<number> = new Set(),
): FormulaPart[] {
	const parts: FormulaPart[] = [];
	// PDFium can emit a formula's brackets out of order. All its characters go
	// to one part, placed where the first of them appeared.
	const formulaParts = new Map<FormulaBox, FormulaPart>();
	let current: FormulaPart | undefined;
	let isApart = false;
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
			} else if (current?.kind !== "text" || isApart !== apart.has(index)) {
				isApart = apart.has(index);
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

	const glyphs =
		geometry && pageSize?.width && pageSize.height
			? { geometry, size: pageSize }
			: null;
	const allChars = glyphs
		? pageChars(page - 1, glyphs.geometry, glyphs.size)
		: [];
	const chars = (textSlices ?? []).flatMap(({ charIndex, charCount }) =>
		allChars.slice(charIndex, charIndex + charCount),
	);
	let { hits, coverage } = match(layoutFormulaBoxes(regions));
	// Without layout data, or where it missed the equation, fall back to the
	// glyph geometry that already keeps display lines out of body selections.
	const scan =
		glyphs && hits.size === 0
			? scannedBoxes(glyphs.geometry, glyphs.size)
			: null;
	if (scan) {
		({ hits, coverage } = match(
			scan.formulas.filter(
				(box) => !isLabelledOtherwise(box, selected, regions),
			),
		));
	}
	const scannedNumbers = scan?.numbers ?? [];
	const allNumbers = [...numbers, ...scannedNumbers];
	const formulaOnly = coverage >= FORMULA_ONLY_COVERAGE;
	const formulas = [...hits]
		.filter(
			([box]) =>
				formulaOnly ||
				selectedWidth(box, chars, allChars, allNumbers, padX, padY) >=
					MIN_FORMULA_WIDTH,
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
	// Half a formula is worse than its text.
	if (
		scan &&
		isCutOff(formulas, chars, scan.text, allNumbers, scan.reach, padX, padY)
	)
		return null;
	const isFormula = (part: FormulaPart) => part.kind === "formula";
	const unverified = scan
		? splitSelection(allChars, formulas, [], padX, padY)
				.filter(isFormula)
				.map((part) => part.slices)
		: undefined;
	const parts = splitSelection(
		chars,
		formulas,
		numbers,
		padX,
		padY,
		scan ? marginWords(allChars, scannedNumbers, scan.columnGap) : undefined,
	);
	if (parts.some(isFormula)) return { bbox, parts, unverified };
	return formulaOnly
		? {
				bbox,
				parts: formulas.map(({ tex }) => ({
					kind: "formula",
					slices: [],
					latex: tex ?? undefined,
				})),
				unverified,
			}
		: null;
}

/** Relations and large operators. Few captions or tables have one. */
const RELATION_RE = /[=<>≠≤≥≈≡≅≃≍∼∝∈∉∋⊂⊃⊆⊇≪≫≺≻≲≳⩽⩾≜≔∑∏∐∫∬∮√∂∇∞]|:[^:]*→/u;
/** Author marks use "∗", and results use "±", so neither counts. */
const OPERATOR_RE = /[−+∓×⋅∘⊕⊗⊙∩∪∧∨→↦⇒⇔∀∃¬⟨⟩‖∥]/u;
const GREEK_RE = /\p{Script=Greek}/u;
/** Two of these make a sentence, whatever math it mentions. */
const RUNNING_WORD_RE =
	/(?<=^|[\s(])(?:an|are|as|be|by|can|from|is|it|of|our|that|the|these|this|was|we|which|with)(?=[\s,.;:)]|$)/giu;

/** Whether text that is laid out like a display formula reads like one. */
function readsAsMath(text: string): boolean {
	const line = text.trim();
	if (
		captionRoleFromText(line).endsWith("_main") ||
		/^\([a-z]\)\s/i.test(line) ||
		(line.match(RUNNING_WORD_RE)?.length ?? 0) >= 2
	)
		return false;
	return (
		RELATION_RE.test(line) ||
		hasMathFontGlyph(line) ||
		(GREEK_RE.test(line) && OPERATOR_RE.test(line))
	);
}

/** Not just the full stop, or the "(3)", that follows an equation. */
function isProse(text: string): boolean {
	return /[\p{L}\p{N}]/u.test(text) && !/^\([\p{L}\p{N}.-]{1,8}\)$/u.test(text);
}

/** Text of each group of slices, in one request. */
async function readGroups(
	groups: readonly PageTextSlice[][],
	readText: (slices: PageTextSlice[]) => Promise<string[]>,
): Promise<string[]> {
	const lines = await readText(groups.flat());
	let offset = 0;
	return groups.map((slices) => {
		const own = lines.slice(offset, offset + slices.length);
		offset += slices.length;
		return own.join(" ");
	});
}

/**
 * Turn a formula selection into what the chat shows and sends. `quote` is the
 * raw text of the whole selection. Without `quoteMarkdown`, some formula has no
 * LaTeX and needs a crop. Null when the text turns out not to be a formula.
 */
export async function readFormulaSelection(
	selection: FormulaSelection,
	quote: string,
	readText?: (slices: PageTextSlice[]) => Promise<string[]>,
): Promise<{ passage: FormulaPassage; quoteMarkdown?: string } | null> {
	const { parts, unverified } = selection;
	if (unverified) {
		const texts = readText ? await readGroups(unverified, readText) : [""];
		if (!texts.every(readsAsMath)) return null;
	}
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
	const texts = await readGroups(
		parts.map((part) => part.slices),
		readText,
	);
	const read = parts
		.map((part, i) => ({
			...part,
			text: cleanPdfText(texts[i].replace(/\s+/g, " ").trim()),
		}))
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
