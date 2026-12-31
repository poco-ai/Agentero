/**
 * Sentence cuts for layout translation.
 *
 * The cut runs on the text-layer string before hyphen healing, so the quote
 * still matches `repre- sentation` in the PDF. Latin `.` `!` `?` end a sentence
 * only before whitespace; `。` `！` `？` end one on their own. Academic
 * abbreviations, block-start enumerators, and decimals are not sentence ends.
 * Normalization stays a separate step.
 */

import { proseMathMatches } from "@/lib/math/title-math";
import {
	type ChainSplitBound,
	isLayoutParagraphContinuation,
	joinContinuationSources,
	LAYOUT_TRANSLATE_CHAIN_MAX_CHARS,
	normalizeLayoutSourceText,
	splitChainTranslation,
} from "@/lib/pdf/layout/layout-translate-source";
import { groupReadingLines } from "@/lib/pdf/layout/reading-order";
import type {
	LayoutTranslateSentence,
	PdfLayoutKind,
} from "@/lib/pdf/layout/types";
import {
	type CharacterStyle,
	type Formula,
	type Paragraph,
	type ReflowStructure,
	reflowDisplayText,
	reflowStructureForText,
	validReflowTranslation,
} from "@/lib/pdf/reflow/types";
import {
	isTocHeadingText,
	lineHasTrailingPageGap,
	parseTocSourceLines,
	splitTocQuotes,
	type TocSourceLineInput,
} from "@/lib/pdf/toc";

const LATIN_SENTENCE_PUNCT = new Set([".", "!", "?"]);
/** CJK stops are unambiguous, so they end a sentence without a following space. */
const CJK_SENTENCE_PUNCT = new Set(["。", "！", "？"]);

function isCloser(ch: string): boolean {
	return (
		ch === '"' ||
		ch === "'" ||
		ch === ")" ||
		ch === "]" ||
		ch === "”" ||
		ch === "’" ||
		ch === "）" ||
		ch === "」"
	);
}

/**
 * Academic abbreviations whose period is not a sentence end.
 * `sec(s)` / `fig(s)` / `tab(s)` / `eq(s)` / `alg(s)` / `ref(s)` / `no(s)` plus
 * the short forms papers actually print (`thm`, `lem`, `vs`, `e.g.`, …).
 */
const PROTECTED_ABBREVIATION =
	/(?:^|[\s([(])(?:secs?|figs?|tabs?|eqs?|algs?|thm|lem|def|prop|cor|refs?|nos?|vs|dr|prof|cf|approx|e\.g|i\.e|w\.r\.t|et\s+al)$/i;

/**
 * Multi-dot abbreviations (e.g. `Ph.D.`, `M.Sc.`, `B.A.`, `U.S.`, `i.i.d.`,
 * `w.r.t.`, `a.m.`) and `etc.` that stay inside a sentence unless the next
 * word opens a new sentence.
 */
const CONTINUATION_DOTTED_ABBREVIATION =
	/(?:^|[^A-Za-z0-9.])(?:(?:[A-Z][A-Za-z]{0,4}\.)+[A-Z][A-Za-z]{0,3}|(?:[a-z]\.)+[a-z])$/;
const CONTINUATION_LOWER_ABBREVIATION =
	/(?:^|[^A-Za-z0-9.])(?:etc|ph\.d|m\.sc|b\.sc|d\.sc|sc\.d|ed\.d|d\.phil|m\.phil|b\.eng|m\.eng|ll\.m|ll\.b)$/i;
const CONTINUATION_TIME_ABBREVIATION = /(?:^|[^A-Za-z.])(?:a\.m|p\.m)$/i;

function isContinuationAbbreviation(before: string): boolean {
	return (
		CONTINUATION_DOTTED_ABBREVIATION.test(before) ||
		CONTINUATION_LOWER_ABBREVIATION.test(before) ||
		CONTINUATION_TIME_ABBREVIATION.test(before)
	);
}

function continuesAfterAbbreviation(before: string, after: string): boolean {
	// Require evidence of continuation. A year, a parenthesized sentence or
	// an uncased script can all start a new sentence after a degree or time.
	if (/^["'“‘«]?\p{Ll}/u.test(after)) return true;
	// A degree embedded in Chinese prose, e.g. 他获得了 Ph.D. 学位。
	if (/^\p{Script=Han}/u.test(after))
		return /[\p{Script=Han}（]\s?[A-Za-z.]+$/u.test(before);
	// Keep initialisms attached to institutional names like U.S. Department of Energy.
	return (
		/(?:^|[^A-Za-z0-9.])(?:[A-Z]\.)+[A-Z]$/.test(before) &&
		/^(?:Department|Ministry|Office|Institute|Bureau|Agency) (?:of|for) \p{Lu}/u.test(
			after,
		)
	);
}

/** `1.` / `2.1.` / `A.` at the start of the block, not a sentence end. */
function isBlockStartEnumerator(before: string): boolean {
	return /^(?:\d+(?:\.\d+)*|[A-Z])$/.test(before);
}

/** Abbreviation, dot-leader run, or block-start enumerator — the period stays inside. */
function isProtectedPeriod(text: string, index: number, end: number): boolean {
	if (text[index] !== ".") return false;
	// Never split inside spaced dot runs (`. . .`) or trailing dots of ellipses/leaders.
	if (/^\s+\./.test(text.slice(end)) || /\.\s+$/.test(text.slice(0, index))) {
		return true;
	}
	const before = text.slice(0, index);
	if (PROTECTED_ABBREVIATION.test(before)) return true;
	if (isBlockStartEnumerator(before)) return true;
	return (
		isContinuationAbbreviation(before) &&
		continuesAfterAbbreviation(before, text.slice(end).trimStart())
	);
}

/**
 * Sentence pairs for a catalog entry. A block translated as one string still
 * needs quotes, or the translation pane has nothing to light.
 */
export function withHoverSentences<
	T extends {
		raw?: string;
		source: string;
		sentences?: readonly { quote: string; translated: string }[];
	},
>(item: T): T {
	if (item.sentences?.length) return item;
	const quotes = splitLayoutSentences(
		item.raw?.trim() ? item.raw : item.source,
	);
	if (!quotes.length) return item;
	return {
		...item,
		sentences: quotes.map((quote) => ({ quote, translated: "" })),
	} as T;
}

/**
 * Split prose into sentence quotes. Whitespace is collapsed; hyphens stay.
 * A string with no sentence end is returned as one quote.
 */
export function splitLayoutSentences(raw: string): string[] {
	const text = raw.replace(/\s+/g, " ").trim();
	if (!text) return [];
	const tocQuotes = splitTocQuotes(text);
	if (tocQuotes) return tocQuotes;
	const cuts: number[] = [];
	const formulas = proseMathMatches(text);
	let math = formulas.next().value;
	for (let i = 0; i < text.length; i++) {
		if (math && i === math.index) {
			i += math.consumed - 1;
			math = formulas.next().value;
			continue;
		}
		const ch = text[i];
		if (!ch) continue;
		const cjk = CJK_SENTENCE_PUNCT.has(ch);
		if (!cjk && !LATIN_SENTENCE_PUNCT.has(ch)) continue;
		let end = i + 1;
		while (end < text.length && isCloser(text[end] ?? "")) end += 1;
		if (!cjk) {
			const next = text[end];
			if (next !== undefined && !/\s/.test(next)) continue;
			if (isProtectedPeriod(text, i, end)) continue;
		}
		cuts.push(end);
	}
	if (cuts.length === 0) return [text];
	const out: string[] = [];
	let start = 0;
	for (const cut of cuts) {
		const slice = text.slice(start, cut).trim();
		if (slice) out.push(slice);
		start = cut;
		while (start < text.length && /\s/.test(text[start] ?? "")) start += 1;
	}
	const tail = text.slice(start).trim();
	if (tail) out.push(tail);
	return out.length > 0 ? out : [text];
}

export type QuoteMemberRange = {
	memberIndex: number;
	start: number;
	end: number;
};

/**
 * Join chain members for sentence cutting. Unlike the engine join, a trailing
 * hyphen is kept so the quote still matches the text layer.
 */
export function joinMemberQuotes(pieces: readonly string[]): {
	text: string;
	ranges: QuoteMemberRange[];
} {
	let text = "";
	const ranges: QuoteMemberRange[] = [];
	pieces.forEach((piece, memberIndex) => {
		const cleaned = piece.replace(/\s+/g, " ").trim();
		if (!cleaned) {
			ranges.push({ memberIndex, start: text.length, end: text.length });
			return;
		}
		if (text) text += " ";
		const start = text.length;
		text += cleaned;
		ranges.push({ memberIndex, start, end: text.length });
	});
	return { text, ranges };
}

/** Collapse whitespace so quote comparisons ignore line-break spacing. */
export function normalizeSentenceKey(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Chinese sentence joins have no space. Every other target language inserts one.
 */
export function translationJoinsWithSpace(targetLang: string): boolean {
	const code = targetLang.trim().toLowerCase();
	if (code === "zh" || code === "chinese" || code.startsWith("zh-")) {
		return false;
	}
	return true;
}

export function joinTranslatedDisplays(
	parts: readonly string[],
	targetLang: string,
): string {
	const gap = translationJoinsWithSpace(targetLang) ? " " : "";
	return parts
		.map((part) => part.trim())
		.filter(Boolean)
		.join(gap);
}

export type LayoutTranslateSentenceNode = {
	index: number;
	text: string;
};

/**
 * Span texts for one overlay paragraph. The gap is whatever makes the spans
 * concatenate back to `text`, so the fit pass still sees the same string.
 * Returns null when the pairs do not rebuild that string.
 */
export function layoutTranslateSentenceNodes(
	text: string,
	sentences: readonly { translated: string; display?: string }[] | undefined,
): { nodes: LayoutTranslateSentenceNode[]; gap: string } | null {
	if (!sentences?.length) return null;
	const nodes: LayoutTranslateSentenceNode[] = [];
	sentences.forEach((sentence, index) => {
		const piece = (sentence.display ?? sentence.translated).trim();
		if (piece) nodes.push({ index, text: piece });
	});
	if (nodes.length === 0) return null;
	const pieces = nodes.map((node) => node.text);
	const trimmed = text.trim();
	if (pieces.join("") === trimmed) return { nodes, gap: "" };
	if (pieces.join(" ") === trimmed) return { nodes, gap: " " };
	if (pieces.join("\n") === trimmed) return { nodes, gap: "\n" };
	return null;
}

/**
 * Place reflow units into the sentence that owns their translation offset.
 * When the pairs do not rebuild the block, every unit stays in one group.
 */
export function groupReflowUnitsBySentence<
	T extends { translatedOffset: number },
>(
	translated: string,
	sentences: readonly { translated: string; display?: string }[] | undefined,
	units: readonly T[],
): { index?: number; units: T[] }[] {
	const split = layoutTranslateSentenceNodes(translated, sentences);
	if (!split) return [{ units: [...units] }];
	let offset = 0;
	const groups = split.nodes.map((node) => {
		const start = offset;
		offset += node.text.length + split.gap.length;
		return { index: node.index, start, units: [] as T[] };
	});
	let current = 0;
	for (const unit of units) {
		while (
			current + 1 < groups.length &&
			unit.translatedOffset >= (groups[current + 1]?.start ?? offset)
		)
			current += 1;
		groups[current]?.units.push(unit);
	}
	return groups;
}

/**
 * Indexes of sentences covered by an annotation quote: one sentence, or a run
 * of consecutive sentences joined in order. A quote that only partly overlaps
 * a sentence does not match.
 */
export function matchingSentenceIndexes(
	sentences: readonly { quote: string }[],
	quote: string,
): number[] {
	const target = normalizeSentenceKey(quote);
	if (!target || sentences.length === 0) return [];
	for (let start = 0; start < sentences.length; start++) {
		let joined = "";
		for (let end = start; end < sentences.length; end++) {
			const piece = normalizeSentenceKey(sentences[end]?.quote ?? "");
			if (!piece) break;
			joined = joined ? `${joined} ${piece}` : piece;
			if (joined === target) {
				const indexes: number[] = [];
				for (let i = start; i <= end; i++) indexes.push(i);
				return indexes;
			}
			if (joined.length > target.length) break;
		}
	}
	return [];
}

/**
 * Sentences whose quotes the annotation text covers exactly.
 *
 * Used only while sentence glyph boxes are not available yet. A highlight may
 * quote sentences that continue in another box, so a sentence matches when the
 * quote is that sentence, contains it as a whole sentence, or is the same
 * letters with punctuation dropped. A fragment inside a sentence does not
 * match: the same word can sit in several sentences, and position decides
 * which one once glyph boxes are known.
 */
export function sentenceIndexesCoveredByQuote(
	sentences: readonly { quote: string }[],
	quote: string,
): number[] {
	const exact = matchingSentenceIndexes(sentences, quote);
	if (exact.length > 0) return exact;
	const target = normalizeSentenceKey(quote);
	if (!target) return [];
	const hit: number[] = [];
	sentences.forEach((sentence, index) => {
		const piece = normalizeSentenceKey(sentence.quote);
		if (!piece) return;
		if (
			target === piece ||
			target.startsWith(`${piece} `) ||
			target.endsWith(` ${piece}`) ||
			target.includes(` ${piece} `)
		) {
			hit.push(index);
		}
	});
	if (hit.length > 0) return hit;
	const foldedTarget = foldQuoteKey(target);
	if (!foldedTarget) return [];
	const partial: number[] = [];
	sentences.forEach((sentence, index) => {
		const piece = foldQuoteKey(sentence.quote);
		if (piece === foldedTarget) partial.push(index);
	});
	return partial;
}

/** Letters and digits only, so spacing and punctuation do not block a match. */
function foldQuoteKey(text: string): string {
	return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Union of sentences a page's highlight quotes should tint. */
export function tintedSentenceIndexes(
	sentences: readonly { quote: string }[] | undefined,
	quotes: readonly string[] | undefined,
): number[] {
	if (!sentences?.length || !quotes?.length) return [];
	const indexes = new Set<number>();
	for (const quote of quotes) {
		for (const index of sentenceIndexesCoveredByQuote(sentences, quote)) {
			indexes.add(index);
		}
	}
	return [...indexes];
}

export type LayoutSentenceSpan = {
	memberIndex: number;
	/** Characters of the quote that sit in this member, excluding the join space. */
	rawLength: number;
};

export type ChainMemberInput = {
	raw?: string;
	source: string;
	kind: PdfLayoutKind;
	pageIndex?: number;
	reflow?: Paragraph;
};

export type ReflowTokenOrigin = {
	spanIndex: number;
	memberIndex: number;
	kind: "F" | "S";
	mergedId: string;
	originalId: string;
};

export type ReflowMergeMeta = {
	/** Combined formula & style contract in temporary merged ID space. */
	structure: ReflowStructure;
	/** Maps every remapped `⟪F*⟫` / `⟪S*⟫` token back to its owning member. */
	tokenOrigins: ReflowTokenOrigin[];
	/** Per-span standalone drafts in each member's local ID space (fallback). */
	fallbackDrafts: LayoutSentenceDraft[];
	/** Member paragraph references (when present) for per-slice validation. */
	memberMeta: {
		memberIndex: number;
		paragraph?: Paragraph;
		openStyleBefore?: string;
		closeStyleAfter?: string;
	}[];
};

/** One sentence cut from a chain, before it is translated. */
export type LayoutSentenceDraft = {
	quote: string;
	source: string;
	spans: LayoutSentenceSpan[];
	/** Style tags immediately outside this sentence in the same paragraph. */
	openStyleBefore?: string;
	closeStyleAfter?: string;
	/** True when this draft came from a recognized table-of-contents block. */
	tocEntry?: boolean;
	/** Present when a cross-block sentence merges at least one reflow member. */
	reflowMerge?: ReflowMergeMeta;
};

export function reflowSentenceValidator(
	p: Paragraph | ReflowStructure,
	draft: Pick<
		LayoutSentenceDraft,
		"source" | "openStyleBefore" | "closeStyleAfter"
	>,
) {
	const prefix =
		draft.openStyleBefore === undefined ? "" : `⟪S${draft.openStyleBefore}⟫`;
	const suffix =
		draft.closeStyleAfter === undefined ? "" : `⟪/S${draft.closeStyleAfter}⟫`;
	const structure =
		"protectedText" in p
			? draft.source === p.protectedText
				? p
				: reflowStructureForText(p, prefix + draft.source + suffix)
			: p;
	// Supply missing neighbors for validation only. The assembled paragraph
	// still has exactly one open/close pair for each original style.
	return (text: string) =>
		validReflowTranslation(structure, prefix + text + suffix);
}

function reflowParagraphLines(p: Paragraph): TocSourceLineInput[] {
	if (!p.characters.length) return [];
	const lines = groupReadingLines(p.characters, (c) => ({
		x: c.box.x,
		y: c.box.y,
		width: c.box.w,
		height: c.box.h,
		size: c.style.size,
	}));
	return lines
		.map((line) => {
			let text = "";
			let previous: (typeof line.items)[number] | undefined;
			for (const c of line.items) {
				if (
					previous &&
					c.box.x - (previous.box.x + previous.box.w) > p.style.size * 0.16 &&
					!/\s$/u.test(text) &&
					!/^\s/u.test(c.text)
				) {
					text += " ";
				}
				text += c.text;
				previous = c;
			}
			return {
				text: text.replace(/\s+/gu, " ").trim(),
				hasPageGap: lineHasTrailingPageGap(line.items, p.style.size),
			};
		})
		.filter((line) => line.text.length > 0);
}

function reflowTocQuotes(p: Paragraph): { quotes: string[]; toc: boolean } {
	const flatToc = splitTocQuotes(p.source.replace(/\s+/gu, " ").trim());
	const lines = reflowParagraphLines(p);
	if (lines.length >= 2) {
		const parsed = parseTocSourceLines(lines);
		const leaderCount = parsed.filter((entry) => entry.hasLeader).length;
		const isTocBlock =
			leaderCount >= 2 ||
			(parsed.length >= 3 &&
				parsed.every(
					(entry) =>
						Boolean(entry.number) &&
						Boolean(entry.hasPageGap) &&
						/^\d+$/.test(entry.page),
				));
		if (isTocBlock) {
			const quotes: string[] = [];
			const firstLine = lines[0]?.text.trim() ?? "";
			if (firstLine && isTocHeadingText(firstLine)) quotes.push(firstLine);
			for (const entry of parsed) quotes.push(entry.raw);
			const compact = (value: string) => value.replace(/\s/gu, "");
			if (compact(quotes.join("")) === compact(p.source)) {
				return { quotes, toc: true };
			}
		}
	}
	if (flatToc) return { quotes: flatToc, toc: true };
	return { quotes: splitLayoutSentences(p.source), toc: false };
}

/** Cut the original reflow paragraph while keeping formula and style tokens
 * attached to the matching sentence. An indivisible structure stays a block. */
export function draftReflowSentences(p: Paragraph): LayoutSentenceDraft[] {
	const draft = (
		quote: string,
		source: string,
		tocEntry?: boolean,
	): LayoutSentenceDraft => ({
		quote,
		source,
		spans: [{ memberIndex: 0, rawLength: quote.length }],
		...(tocEntry ? { tocEntry: true } : {}),
	});
	const { quotes, toc } = reflowTocQuotes(p);
	const whole = [
		draft(p.source, p.protectedText, toc && !isTocHeadingText(p.source)),
	];
	if (quotes.filter((quote) => /[\p{L}\p{N}]/u.test(quote)).length < 2)
		return whole;

	// Map visible characters to protected offsets. Every character of an
	// atomic formula shares the same end, so a cut cannot bisect the token.
	const compact = (text: string) => text.replace(/\s/g, "");
	let visible = "";
	const ends: number[] = [];
	for (const match of p.protectedText.matchAll(/⟪(?:F|\/?S)\d+⟫|./gsu)) {
		const value = compact(reflowDisplayText(p, match[0]));
		visible += value;
		for (let i = 0; i < value.length; i++)
			ends.push(match.index + match[0].length);
	}
	if (visible !== compact(p.source)) return whole;

	let count = 0;
	let start = 0;
	let activeStyle: string | undefined;
	const drafts: LayoutSentenceDraft[] = [];
	for (const [index, quote] of quotes.entries()) {
		count += compact(quote).length;
		let end = ends[count - 1];
		if (end === undefined || end === ends[count]) return whole;
		const close = p.protectedText.slice(end).match(/^(?:\s*⟪\/S\d+⟫)*/u)?.[0];
		end =
			index === quotes.length - 1
				? p.protectedText.length
				: end + (close?.length ?? 0);
		const source = p.protectedText.slice(start, end).trim();
		const openStyleBefore = activeStyle;
		for (const tag of source.matchAll(/⟪(\/?)S(\d+)⟫/gu))
			activeStyle = tag[1] ? undefined : tag[2];
		const sentence = {
			...draft(quote, source, toc && !isTocHeadingText(quote)),
			openStyleBefore,
			closeStyleAfter: activeStyle,
		};
		if (!reflowSentenceValidator(p, sentence)(source)) return whole;
		drafts.push(sentence);
		start = end;
	}
	return drafts;
}

function memberQuoteText(member: { raw?: string; source: string }): string {
	return member.raw?.trim() ? member.raw : member.source;
}

/**
 * Cut a chain into sentences on the text-layer strings. `source` is normalized
 * per sentence; `quote` keeps hyphens so a later locate still hits the PDF.
 */
export function draftChainSentences(
	members: readonly {
		raw?: string;
		source: string;
		kind: PdfLayoutKind;
	}[],
): LayoutSentenceDraft[] {
	if (members.length === 0) return [];
	const { text, ranges } = joinMemberQuotes(members.map(memberQuoteText));
	if (!text) return [];
	const tocQuotes = splitTocQuotes(text);
	const quotes = tocQuotes ?? splitLayoutSentences(text);
	const drafts: LayoutSentenceDraft[] = [];
	let cursor = 0;
	for (const quote of quotes) {
		const at = text.indexOf(quote, cursor);
		const start = at >= 0 ? at : cursor;
		const end = Math.min(text.length, start + quote.length);
		const spans: LayoutSentenceSpan[] = [];
		for (const range of ranges) {
			const lo = Math.max(range.start, start);
			const hi = Math.min(range.end, end);
			if (hi > lo) {
				spans.push({ memberIndex: range.memberIndex, rawLength: hi - lo });
			}
		}
		const kind = members[spans[0]?.memberIndex ?? 0]?.kind;
		const source = normalizeLayoutSourceText(quote, kind).trim() || quote;
		drafts.push({
			quote,
			source,
			spans,
			...(tocQuotes && !isTocHeadingText(quote) ? { tocEntry: true } : {}),
		});
		cursor = Math.max(cursor, end);
	}
	return drafts;
}

const REFLOW_TAG_PATTERN = /⟪(F|S|\/S)(\d+)⟫/gu;

type BoundaryEntry = {
	memberIndex: number;
	draft: LayoutSentenceDraft;
};

function mergeBoundaryDrafts(
	group: readonly BoundaryEntry[],
	members: readonly ChainMemberInput[],
): LayoutSentenceDraft {
	if (group.length === 1) return group[0]?.draft as LayoutSentenceDraft;
	const { text: quote } = joinMemberQuotes(group.map((e) => e.draft.quote));
	const formulas: Formula[] = [];
	const styles: Record<string, CharacterStyle> = {};
	const tokenOrigins: ReflowTokenOrigin[] = [];
	const fallbackDrafts: LayoutSentenceDraft[] = [];
	const memberMeta: ReflowMergeMeta["memberMeta"] = [];
	let nextFormulaId = 0;
	let nextStyleId = 0;
	let joinedSource = "";
	let mergedOpenStyle: string | undefined;
	let mergedCloseStyle: string | undefined;

	group.forEach((entry, spanIndex) => {
		const member = members[entry.memberIndex];
		const paragraph = member?.reflow;
		const draft = entry.draft;
		fallbackDrafts.push(draft);
		memberMeta.push({
			memberIndex: entry.memberIndex,
			paragraph,
			openStyleBefore: draft.openStyleBefore,
			closeStyleAfter: draft.closeStyleAfter,
		});
		let pieceSource = draft.source;
		if (paragraph) {
			const formulaMap = new Map<string, string>();
			const styleMap = new Map<string, string>();
			const mapFormula = (originalId: string): string => {
				const existing = formulaMap.get(originalId);
				if (existing !== undefined) return existing;
				const mergedId = String(nextFormulaId++);
				formulaMap.set(originalId, mergedId);
				const formula = paragraph.formulas.find((f) => f.id === originalId);
				if (formula) formulas.push({ ...formula, id: mergedId });
				tokenOrigins.push({
					spanIndex,
					memberIndex: entry.memberIndex,
					kind: "F",
					mergedId,
					originalId,
				});
				return mergedId;
			};
			const mapStyle = (originalId: string): string => {
				const existing = styleMap.get(originalId);
				if (existing !== undefined) return existing;
				const mergedId = String(nextStyleId++);
				styleMap.set(originalId, mergedId);
				const style = paragraph.styles[originalId];
				if (style) styles[mergedId] = style;
				tokenOrigins.push({
					spanIndex,
					memberIndex: entry.memberIndex,
					kind: "S",
					mergedId,
					originalId,
				});
				return mergedId;
			};
			const mappedOpen =
				draft.openStyleBefore !== undefined
					? mapStyle(draft.openStyleBefore)
					: undefined;
			const mappedClose =
				draft.closeStyleAfter !== undefined
					? mapStyle(draft.closeStyleAfter)
					: undefined;
			pieceSource = draft.source.replace(
				REFLOW_TAG_PATTERN,
				(_full, kind: string, id: string) => {
					if (kind === "F") return `⟪F${mapFormula(id)}⟫`;
					const mapped = mapStyle(id);
					return kind === "S" ? `⟪S${mapped}⟫` : `⟪/S${mapped}⟫`;
				},
			);
			if (spanIndex === 0) mergedOpenStyle = mappedOpen;
			if (spanIndex === group.length - 1) mergedCloseStyle = mappedClose;
		}
		joinedSource = joinedSource
			? joinContinuationSources(joinedSource, pieceSource)
			: pieceSource;
	});

	return {
		quote,
		source: joinedSource,
		spans: group.map((entry) => ({
			memberIndex: entry.memberIndex,
			rawLength: entry.draft.quote.length,
		})),
		openStyleBefore: mergedOpenStyle,
		closeStyleAfter: mergedCloseStyle,
		reflowMerge: {
			structure: { formulas, styles },
			tokenOrigins,
			fallbackDrafts,
			memberMeta,
		},
	};
}

function canMergeBoundaryDrafts(
	prevMember: ChainMemberInput,
	prevDraft: LayoutSentenceDraft,
	nextMember: ChainMemberInput,
	nextDraft: LayoutSentenceDraft,
	currentJoinedLength: number,
): boolean {
	if (prevDraft.tocEntry || nextDraft.tocEntry) return false;
	const prevSide = {
		kind: prevMember.kind,
		pageIndex: prevMember.pageIndex ?? 0,
		source: prevDraft.source,
	};
	const nextSide = {
		kind: nextMember.kind,
		pageIndex: nextMember.pageIndex ?? prevSide.pageIndex + 1,
		source: nextDraft.source,
	};
	if (!isLayoutParagraphContinuation(prevSide, nextSide)) return false;
	return (
		currentJoinedLength + 1 + nextDraft.source.length <=
		LAYOUT_TRANSLATE_CHAIN_MAX_CHARS
	);
}

/**
 * Draft sentences for any chain (pure non-reflow, single reflow, or multi-block
 * chain containing reflow paragraphs). For multi-block reflow chains, complete
 * intra-block sentences stay isolated with their own local contracts and only
 * unfinished boundary sentences are merged across adjacent blocks.
 */
export function draftChainLayoutSentences(
	members: readonly ChainMemberInput[],
): LayoutSentenceDraft[] {
	if (members.length === 0) return [];
	if (!members.some((member) => Boolean(member.reflow))) {
		return draftChainSentences(members);
	}
	if (members.length === 1 && members[0]?.reflow) {
		return draftReflowSentences(members[0].reflow);
	}

	const draftsByMember = members.map((member, memberIndex) => {
		const raw = member.reflow
			? draftReflowSentences(member.reflow)
			: draftChainSentences([member]);
		return raw.map((draft) => ({
			...draft,
			spans: [{ memberIndex, rawLength: draft.quote.length }],
		}));
	});

	const out: LayoutSentenceDraft[] = [];
	let pendingGroup: BoundaryEntry[] = [];
	let pendingJoinedLength = 0;

	const flushPending = () => {
		if (pendingGroup.length === 0) return;
		out.push(mergeBoundaryDrafts(pendingGroup, members));
		pendingGroup = [];
		pendingJoinedLength = 0;
	};

	for (let memberIndex = 0; memberIndex < members.length; memberIndex++) {
		const member = members[memberIndex] as ChainMemberInput;
		const memberDrafts = draftsByMember[memberIndex] ?? [];
		if (memberDrafts.length === 0) {
			flushPending();
			continue;
		}
		const first = memberDrafts[0] as LayoutSentenceDraft;
		const prevEntry = pendingGroup.at(-1);
		if (
			prevEntry &&
			canMergeBoundaryDrafts(
				members[prevEntry.memberIndex] as ChainMemberInput,
				prevEntry.draft,
				member,
				first,
				pendingJoinedLength,
			)
		) {
			pendingGroup.push({ memberIndex, draft: first });
			pendingJoinedLength += 1 + first.source.length;
			if (memberDrafts.length > 1) {
				flushPending();
				for (let j = 1; j < memberDrafts.length - 1; j++) {
					out.push(memberDrafts[j] as LayoutSentenceDraft);
				}
				const last = memberDrafts[
					memberDrafts.length - 1
				] as LayoutSentenceDraft;
				pendingGroup = [{ memberIndex, draft: last }];
				pendingJoinedLength = last.source.length;
			}
			continue;
		}
		flushPending();
		for (let j = 0; j < memberDrafts.length - 1; j++) {
			out.push(memberDrafts[j] as LayoutSentenceDraft);
		}
		const last = memberDrafts[memberDrafts.length - 1] as LayoutSentenceDraft;
		pendingGroup = [{ memberIndex, draft: last }];
		pendingJoinedLength = last.source.length;
	}
	flushPending();
	return out;
}

/**
 * Split a merged reflow sentence translation back across its spans while
 * keeping every formula and style token inside its owning member and restoring
 * original local IDs. Returns null if token order broke or any reflow member
 * slice fails structural validation.
 */
export function splitMergedReflowTranslation(
	draft: LayoutSentenceDraft,
	translated: string,
): string[] | null {
	const meta = draft.reflowMerge;
	if (!meta) return null;
	const text = translated.trim();
	const spanCount = draft.spans.length;
	if (spanCount <= 1) return [text];

	const originsByKey = new Map<string, ReflowTokenOrigin>();
	for (const origin of meta.tokenOrigins) {
		originsByKey.set(`${origin.kind}${origin.mergedId}`, origin);
	}

	const matches: {
		start: number;
		end: number;
		spanIndex: number;
	}[] = [];
	for (const match of text.matchAll(REFLOW_TAG_PATTERN)) {
		const rawKind = match[1] === "F" ? "F" : "S";
		const origin = originsByKey.get(`${rawKind}${match[2]}`);
		if (!origin) return null;
		matches.push({
			start: match.index,
			end: match.index + match[0].length,
			spanIndex: origin.spanIndex,
		});
	}

	const bounds: ChainSplitBound[] = [];
	for (let b = 0; b < spanCount - 1; b++) {
		let min = 0;
		let max = text.length;
		for (const m of matches) {
			if (m.spanIndex <= b) min = Math.max(min, m.end);
			else max = Math.min(max, m.start);
		}
		if (min > max) return null;
		bounds.push({ min, max });
	}

	const rawSlices = splitChainTranslation(
		text,
		draft.spans.map((span) => span.rawLength),
		bounds,
	);
	if (rawSlices.length !== spanCount) return null;

	const restoredSlices: string[] = [];
	for (let s = 0; s < spanCount; s++) {
		const slice = (rawSlices[s] ?? "").trim();
		if (!slice) return null;
		let badToken = false;
		const local = slice.replace(
			REFLOW_TAG_PATTERN,
			(_full, kind: string, mergedId: string) => {
				const rawKind = kind === "F" ? "F" : "S";
				const origin = originsByKey.get(`${rawKind}${mergedId}`);
				if (!origin || origin.spanIndex !== s) {
					badToken = true;
					return "";
				}
				return kind === "F"
					? `⟪F${origin.originalId}⟫`
					: kind === "S"
						? `⟪S${origin.originalId}⟫`
						: `⟪/S${origin.originalId}⟫`;
			},
		);
		if (badToken || !local.trim()) return null;
		const memberInfo = meta.memberMeta[s];
		const fallback = meta.fallbackDrafts[s];
		if (memberInfo?.paragraph && fallback) {
			if (!reflowSentenceValidator(memberInfo.paragraph, fallback)(local)) {
				return null;
			}
		}
		restoredSlices.push(local);
	}
	return restoredSlices;
}

function reflowMergeDisplayText(meta: ReflowMergeMeta, text: string): string {
	return text
		.replace(
			/⟪F(\d+)⟫/gu,
			(_, id: string) =>
				meta.structure.formulas.find((f) => f.id === id)?.text ?? "",
		)
		.replace(/⟪\/?S\d+⟫/gu, "");
}

/**
 * Paint each sentence's translation into the chain members that contain it.
 * A sentence that spans boxes is split only within itself. `display` is omitted
 * when the member shows the whole sentence.
 */
export function paintSentenceTranslations(
	drafts: readonly LayoutSentenceDraft[],
	translations: readonly string[],
	memberCount: number,
	targetLang: string,
): { translated: string; sentences: LayoutTranslateSentence[] }[] {
	const slices: string[][] = Array.from({ length: memberCount }, () => []);
	const sentences: LayoutTranslateSentence[][] = Array.from(
		{ length: memberCount },
		() => [],
	);
	drafts.forEach((draft, index) => {
		const translated = (translations[index] ?? "").trim();
		if (!translated) return;
		const spans = draft.spans.filter(
			(span) =>
				span.rawLength > 0 &&
				span.memberIndex >= 0 &&
				span.memberIndex < memberCount,
		);
		if (spans.length === 0) return;
		const mergedSlices = draft.reflowMerge
			? splitMergedReflowTranslation(draft, translated)
			: null;
		if (draft.reflowMerge && !mergedSlices) return;
		const parts =
			mergedSlices ??
			(spans.length === 1
				? [translated]
				: splitChainTranslation(
						translated,
						spans.map((span) => span.rawLength),
					));
		const wholeDisplay = draft.reflowMerge
			? reflowMergeDisplayText(draft.reflowMerge, translated).trim()
			: translated;
		spans.forEach((span, spanIndex) => {
			const display = (parts[spanIndex] ?? "").trim();
			if (!display) return;
			slices[span.memberIndex]?.push(display);
			const localSource =
				draft.reflowMerge?.fallbackDrafts[spanIndex]?.source ?? draft.source;
			const sentence: LayoutTranslateSentence = {
				quote: draft.quote,
				source: localSource,
				translated: wholeDisplay || translated,
			};
			if (display !== sentence.translated) sentence.display = display;
			sentences[span.memberIndex]?.push(sentence);
		});
	});
	const joinTocLines =
		drafts.length > 1 && drafts.some((draft) => draft.tocEntry);
	return slices.map((parts, index) => ({
		translated: joinTocLines
			? parts
					.map((part) => part.trim())
					.filter(Boolean)
					.join("\n")
			: joinTranslatedDisplays(parts, targetLang),
		sentences: sentences[index] ?? [],
	}));
}
