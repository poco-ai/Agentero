/**
 * Which translated sentence an English highlight should color.
 *
 * The highlight already stores the English glyph boxes the reader marked.
 * Each sentence can be located to its own English glyph boxes. Overlap picks
 * the sentence across the page. Text is a stand-in for unlocated blocks.
 */

import type { HighlightColor } from "@/lib/pdf/highlight/palette";
import type { HighlightQuoteTint } from "@/lib/pdf/highlight/translated-geometry";
import type {
	PdfHighlightRect,
	PdfTextMarkupKind,
} from "@/lib/pdf/highlight/types";
import { sentenceIndexesCoveredByQuote } from "@/lib/pdf/layout/layout-sentences";
import { isLayoutTranslateItemPainted } from "@/lib/pdf/layout/layout-translate-reliable";
import type { LayoutTranslateItem } from "@/lib/pdf/layout/types";
import { sourceTerm, type TermEntries, translatedTerm } from "./word-alignment";

/** Sentence-level tint: the color and shape to paint plus the owning highlight. */
export type HighlightTint = {
	color: HighlightColor;
	shape: PdfTextMarkupKind;
	highlightId: string;
	hint?: boolean;
	target?: string;
};

export type TranslateSentenceTint = readonly HighlightTint[];
type PageTints = ReadonlyMap<
	string,
	ReadonlyMap<number, TranslateSentenceTint>
>;

/** Cut once per matched word, leaving a single background on uncovered text. */
export function sentenceTintRuns(
	text: string,
	paints: TranslateSentenceTint = [],
) {
	const words: { start: number; end: number; tint: HighlightTint }[] = [];
	let base: HighlightTint | undefined;
	for (const paint of paints) {
		if (paint.target) {
			const start = text.indexOf(paint.target);
			const end = start + paint.target.length;
			if (start >= 0 && text.lastIndexOf(paint.target) === start) {
				if (!words.some((word) => word.start < end && word.end > start))
					words.push({ start, end, tint: paint });
				continue;
			}
		}
		const background = paint.target ? { ...paint, hint: true } : paint;
		if (!base || (base.hint && !background.hint)) base = background;
	}
	const runs: { start: number; end: number; tint?: HighlightTint }[] = [];
	let cursor = 0;
	for (const word of words.sort((a, b) => a.start - b.start)) {
		if (word.start > cursor)
			runs.push({ start: cursor, end: word.start, tint: base });
		runs.push(word);
		cursor = word.end;
	}
	if (cursor < text.length)
		runs.push({ start: cursor, end: text.length, tint: base });
	return runs;
}

/** Minimum share of the best overlap or of the sentence's own glyph area. */
const MIN_OVERLAP_SHARE = 0.2;

/** Ignore line breaks, hyphenation and punctuation when measuring a selection. */
export function coversSentence(selection: string, sentence: string): boolean {
	const compact = (text: string) =>
		text
			.normalize("NFKC")
			.replace(/[^\p{L}\p{N}]/gu, "")
			.toLowerCase();
	const part = compact(selection);
	const whole = compact(sentence);
	if (!whole || !part) return false;
	if (part.includes(whole)) return true;
	const minimum = Math.ceil(whole.length * 0.8);
	if (part.length < minimum) return false;
	if (whole.includes(part)) return true;
	// A selection spanning sentences may cover just a prefix or suffix here.
	for (let n = Math.min(whole.length, part.length); n >= minimum; n--) {
		if (part.endsWith(whole.slice(0, n)) || part.startsWith(whole.slice(-n)))
			return true;
	}
	return false;
}

function intersectionArea(a: PdfHighlightRect, b: PdfHighlightRect): number {
	const width = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
	const height = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
	if (width <= 0 || height <= 0) return 0;
	return width * height;
}

/**
 * Sentence indexes whose English boxes meet the highlight.
 * A box that only clips the neighbor's edge stays out.
 */
export function sentenceIndexesOverlappingHighlight(
	sentenceRects: readonly (readonly PdfHighlightRect[] | undefined)[],
	highlightRects: readonly PdfHighlightRect[],
): number[] {
	if (!highlightRects.length) return [];
	const areas = sentenceRects.map((rects) => {
		let overlap = 0;
		let area = 0;
		for (const sentence of rects ?? []) {
			area += sentence.w * sentence.h;
			for (const highlight of highlightRects) {
				overlap += intersectionArea(sentence, highlight);
			}
		}
		return { overlap, area };
	});
	const best = areas.reduce((max, { overlap }) => Math.max(max, overlap), 0);
	if (best <= 0) return [];
	const indexes: number[] = [];
	areas.forEach(({ overlap, area }, index) => {
		// A short sentence can be covered even beside a much longer one.
		if (overlap > 0 && overlap >= Math.min(best, area) * MIN_OVERLAP_SHARE) {
			indexes.push(index);
		}
	});
	return indexes;
}

/** Use geometry across the page, with quote matching for unlocated blocks. */
export function sentenceIndexesForHighlightTint(options: {
	sentences: readonly { quote: string }[] | undefined;
	quote: string;
	sentenceRects:
		| readonly (readonly PdfHighlightRect[] | undefined)[]
		| undefined;
	highlightRects: readonly PdfHighlightRect[] | undefined;
}): number[] {
	const { sentenceRects, highlightRects } = options;
	const byQuote = sentenceIndexesCoveredByQuote(
		options.sentences ?? [],
		options.quote,
	);
	if (
		!highlightRects?.length ||
		!sentenceRects?.some((rects) => rects?.length)
	) {
		return byQuote;
	}
	return [
		...sentenceIndexesOverlappingHighlight(sentenceRects, highlightRects),
		...byQuote.filter((index) => sentenceRects[index] === undefined),
	];
}

export type SentenceHighlightProjection = {
	tints: PageTints;
	terms: readonly string[];
	align: (entries: TermEntries) => PageTints;
};

type PendingTerm = {
	itemId: string;
	index: number;
	slot: number;
	source: string;
	translated: string;
	term: string;
};

/** Locate the source once. Dictionary results can only refine a paint within its sentence. */
export function projectSentenceHighlights(options: {
	dictionaryOn: boolean;
	layoutItems?: readonly LayoutTranslateItem[];
	highlightQuotes?: readonly HighlightQuoteTint[];
	sentenceRectsByItemId?: ReadonlyMap<
		string,
		readonly (readonly PdfHighlightRect[])[]
	>;
}): SentenceHighlightProjection {
	const byItem = new Map<string, Map<number, HighlightTint[]>>();
	const pending: PendingTerm[] = [];
	const quotes = options.highlightQuotes;
	const items = options.layoutItems;
	if (!quotes?.length || !items?.length)
		return { tints: byItem, terms: [], align: () => byItem };
	const sentences = items.flatMap((item) => {
		if (!isLayoutTranslateItemPainted(item) || !item.sentences?.length)
			return [];
		const rects = options.sentenceRectsByItemId?.get(item.id);
		const located = rects?.some((sentence) => sentence.length > 0);
		return item.sentences.map(({ quote, translated, display }, index) => ({
			translated,
			display,
			itemId: item.id,
			index,
			quote,
			rects: located ? (rects?.[index] ?? []) : undefined,
		}));
	});
	const sentenceRects = sentences.map(({ rects }) => rects);
	for (const highlight of quotes) {
		const matched = sentenceIndexesForHighlightTint({
			sentences,
			quote: highlight.quote,
			sentenceRects,
			highlightRects: highlight.rects,
		});
		for (const match of matched) {
			const sentence = sentences[match];
			const { itemId, index } = sentence;
			let tints = byItem.get(itemId);
			if (!tints) {
				tints = new Map();
				byItem.set(itemId, tints);
			}
			const hint =
				highlight.shape === "highlight" &&
				!coversSentence(highlight.quote, sentence.quote);
			const paint: HighlightTint = {
				color: highlight.color,
				shape: highlight.shape,
				highlightId: highlight.id,
				...(hint ? { hint: true } : {}),
			};
			let paints = tints.get(index);
			if (!paints) {
				paints = [];
				tints.set(index, paints);
			}
			const slot = paints.push(paint) - 1;
			if (
				options.dictionaryOn &&
				hint &&
				matched.length === 1 &&
				(!sentence.display || sentence.display === sentence.translated) &&
				/\p{Script=Han}/u.test(sentence.translated)
			) {
				const term = sourceTerm(highlight.quote);
				if (term)
					pending.push({
						itemId,
						index,
						slot,
						term,
						source: sentence.quote,
						translated: sentence.translated,
					});
			}
		}
	}
	return {
		tints: byItem,
		terms: pending.map(({ term }) => term),
		align: (entries: TermEntries) =>
			alignSentenceHighlights(byItem, pending, entries),
	};
}

/** Copy only the groups with exact matches. The initial hints stay valid while a lookup is pending. */
function alignSentenceHighlights(
	tints: Map<string, Map<number, HighlightTint[]>>,
	pending: PendingTerm[],
	entries: TermEntries,
): PageTints {
	let aligned = tints;
	for (const { itemId, index, slot, source, translated, term } of pending) {
		const span = translatedTerm(source, translated, term, entries);
		if (!span) continue;
		let item = aligned.get(itemId);
		let paints = item?.get(index);
		if (!item || !paints) continue;
		if (aligned === tints) aligned = new Map(tints);
		if (item === tints.get(itemId)) {
			item = new Map(item);
			aligned.set(itemId, item);
		}
		if (paints === tints.get(itemId)?.get(index)) {
			paints = paints.slice();
			item.set(index, paints);
		}
		paints[slot] = {
			...paints[slot],
			hint: false,
			target: translated.slice(span.start, span.end),
		};
	}
	return aligned;
}

/** Hide only source marks replaced by translated selections or painted sentences. */
export function resolveTranslatedHighlightIds({
	tints,
	translatedPaints,
}: {
	tints: PageTints;
	translatedPaints: readonly { id: string }[];
}): Set<string> {
	const resolved = new Set(translatedPaints.map((paint) => paint.id));
	for (const sentences of tints.values()) {
		for (const paints of sentences.values()) {
			for (const paint of paints) resolved.add(paint.highlightId);
		}
	}
	return resolved;
}
