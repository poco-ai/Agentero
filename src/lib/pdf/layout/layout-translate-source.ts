/**
 * Pre-translation source cleanup and paragraph re-assembly for layout regions.
 *
 * The PDF text layer reaches us space-collapsed (see `title-text.ts`), so
 * line-break hyphenation, ligatures and header/footer runs are spliced into the
 * prose; and a paragraph continued in the next column or on the next page is a
 * separate layout region. Both wreck translation quality, so normalize the text
 * and chain continuation fragments into one translation unit (#340).
 */

import type {
	LayoutTranslateItem,
	LayoutTranslateRegion,
	PdfLayoutRegion,
} from "@/lib/pdf/layout/types";

/** Members of one chain are translated together, then split back per bbox. */
export type LayoutTranslateChain = {
	/** Reading-order fragments; length 1 for a self-contained paragraph. */
	members: LayoutTranslateItem[];
	/** Joined source actually sent to the engine. */
	source: string;
};

/** Keep a chain under the Host `MAX_TEXT_CHARS` (5000) with headroom. */
export const LAYOUT_TRANSLATE_CHAIN_MAX_CHARS = 4000;
export const LAYOUT_TRANSLATE_CHAIN_MAX_MEMBERS = 4;

const LIGATURES: readonly [RegExp, string][] = [
	[/\uFB00/g, "ff"],
	[/\uFB01/g, "fi"],
	[/\uFB02/g, "fl"],
	[/\uFB03/g, "ffi"],
	[/\uFB04/g, "ffl"],
	[/[\uFB05\uFB06]/g, "st"],
];

/** Running header / footer boilerplate that sits inside a body bbox. */
const STAMP_PATTERNS: readonly RegExp[] = [
	/arXiv:\s*\d{4}\.\d{4,5}(?:v\d+)?(?:\s*\[[^\]]{1,24}\])?(?:\s*\d{1,2}\s+[A-Z][a-z]{2,8}\s+\d{4})?/gi,
	/\b(?:Under review|Published|Accepted|Presented)\s+as\s+a\s+(?:conference|workshop|journal)\s+paper\s+at\b[^.]{0,64}?\d{4}\.?/gi,
	/Preprint\.\s*(?:Under review\.\s*)?/g,
];

/** Line-break hyphenation: "repre- sentation" → "representation". */
const HYPHEN_BREAK = /(\p{Ll})[-\u2010\u2011\u2012\u2013]\s+(\p{Ll}+)/gu;

/** "pre- and post-training" is a real construction, not a broken word. */
const HYPHEN_KEEP_NEXT = /^(?:and|or|nor|but|to|vs|versus|per|than)$/i;

const REF_WORD_BEFORE_NUMBER =
	/(?:tables?|figures?|fig\.?|sections?|sec\.?|eqs?\.?|equations?|chapters?|appendix|algorithms?|theorems?|lemmas?|definitions?|pages?|no\.?|version|v\.?|steps?|stages?|phases?|tasks?|levels?|types?|classes?)$/i;

function isLayoutBodyLikeKind(kind: PdfLayoutRegion["kind"]): boolean {
	return kind === "text" || kind === "abstract";
}

/**
 * Drop a page/line number glued to a body paragraph's edge. Only fires on
 * unambiguous shapes: a bare number after a sentence end, or a leading number
 * followed by lowercase prose (a mid-sentence continuation fragment).
 */
function stripEdgeNumbers(text: string): string {
	const out = text.replace(/^(\d{1,4})\s+(?=\p{Ll})/u, "");
	return out.replace(
		/([.!?。！？])\s+\d{1,4}\s*$/u,
		(full, end: string, offset: number) => {
			if (end === "." && /(?:\.\s*){2,}$/u.test(out.slice(0, offset))) {
				return full;
			}
			const lastWord = out.slice(0, offset).trimEnd().split(/\s+/).pop() ?? "";
			return REF_WORD_BEFORE_NUMBER.test(lastWord) ? full : end;
		},
	);
}

/**
 * Clean one region's PDF text before it is sent to a translation engine.
 * Input is the space-collapsed text layer extract; output stays single-line.
 */
export function normalizeLayoutSourceText(
	raw: string,
	kind?: PdfLayoutRegion["kind"],
): string {
	let out = raw.normalize("NFC").replace(/\u00AD/g, "");
	for (const [pattern, replacement] of LIGATURES) {
		out = out.replace(pattern, replacement);
	}
	out = out.replace(/[\u00A0\u2007\u202F\u2028\u2029]/g, " ");
	for (const pattern of STAMP_PATTERNS) {
		out = out.replace(new RegExp(pattern.source, pattern.flags), " ");
	}
	out = out.replace(HYPHEN_BREAK, (full, head: string, tail: string) =>
		HYPHEN_KEEP_NEXT.test(tail) ? full : `${head}${tail}`,
	);
	out = out.replace(/\s+/g, " ").trim();
	if (!kind || isLayoutBodyLikeKind(kind)) out = stripEdgeNumbers(out).trim();
	return out.replace(/\s+/g, " ").trim();
}

/** Only body prose continues across columns and pages. */
export function isLayoutContinuationKind(
	kind: PdfLayoutRegion["kind"],
): boolean {
	return isLayoutBodyLikeKind(kind);
}

/** Sentence-final punctuation, optionally closed by a quote or bracket. */
const SENTENCE_END = /[.!?。！？；;:：][”’"')\]]?$/u;

type ContinuationSide = {
	kind: PdfLayoutRegion["kind"];
	pageIndex: number;
	source: string;
};

const REFLOW_STYLE_TAG = /⟪\/?S\d+⟫/gu;

function stripReflowStyleTags(text: string): string {
	return text.replace(REFLOW_STYLE_TAG, "");
}

/**
 * Running headers sit in a page-margin band. When a header appears on only one
 * page (so `marginHeaderIds` leaves it translatable), it still must not break
 * a cross-page continuation sentence between page `n` and page `n + 1`.
 */
export function isPageMarginHeader(
	item: Pick<LayoutTranslateRegion, "kind" | "bbox">,
): boolean {
	if (item.kind !== "header") return false;
	const marginDistance = Math.min(item.bbox.y, 1 - item.bbox.y - item.bbox.h);
	return marginDistance <= 0.12;
}

const TRAILING_ABBREVIATION =
	/(?:^|[\s([(])(?:secs?|figs?|tabs?|eqs?|algs?|refs?|nos?|vs|dr|prof|cf|approx|e\.g|i\.e|w\.r\.t|et\s+al)\.$/iu;

function hasUnclosedParen(text: string): boolean {
	let depth = 0;
	for (const ch of text) {
		if (ch === "(") depth += 1;
		else if (ch === ")" && depth > 0) depth -= 1;
	}
	return depth > 0;
}

/** True when `next` continues the paragraph started by `prev`. */
export function isLayoutParagraphContinuation(
	prev: ContinuationSide,
	next: ContinuationSide,
): boolean {
	if (!isLayoutContinuationKind(prev.kind)) return false;
	if (!isLayoutContinuationKind(next.kind)) return false;
	const pageGap = next.pageIndex - prev.pageIndex;
	if (pageGap < 0 || pageGap > 1) return false;
	const head = stripReflowStyleTags(prev.source).trim();
	const tail = stripReflowStyleTags(next.source).trim();
	if (!head || !tail) return false;
	// An explicit source ellipsis cannot establish a continuation.
	if (head.endsWith("…")) return false;
	if (/[-\u2010\u2011]$/.test(head)) return true;
	if (TRAILING_ABBREVIATION.test(head)) {
		return /^[\p{Ll}\p{N}([,]/u.test(tail);
	}
	if (SENTENCE_END.test(head)) return false;
	if (head.endsWith("(")) return /^[\p{L}\p{N}]/u.test(tail);
	if (hasUnclosedParen(head) && /[,，]$/.test(head)) {
		return /^[\p{L}\p{N}(]/u.test(tail);
	}
	return /^(?:[\p{Ll}(,]|["'“‘]\p{Ll})/u.test(tail);
}

/** Join two fragments, healing a hyphen left at the column/page break. */
export function joinContinuationSources(head: string, tail: string): string {
	const left = head.trimEnd();
	const right = tail.trimStart();
	const bareTail = stripReflowStyleTags(right);
	if (/[-\u2010\u2011]$/.test(left) && /^\p{Ll}/u.test(bareTail)) {
		return `${left.slice(0, -1)}${right}`;
	}
	return `${left} ${right}`;
}

/**
 * Find up to two adjacent-page boundary regions (previous page's trailing body
 * block and next page's leading body block) that continue across `pageIndex`.
 * Used as read-only context for single-page translation runs so cross-page
 * sentences are not severed at the page boundary.
 */
export function adjacentContinuationContextRegions(
	regions: readonly LayoutTranslateRegion[],
	pageIndex: number,
): LayoutTranslateRegion[] {
	const pageIndices = regions
		.map((region, index) => (region.pageIndex === pageIndex ? index : -1))
		.filter((index) => index >= 0);
	if (pageIndices.length === 0) return [];
	const firstIdx = pageIndices[0] as number;
	const lastIdx = pageIndices[pageIndices.length - 1] as number;
	const pageBody = regions
		.slice(firstIdx, lastIdx + 1)
		.filter((region) => isLayoutContinuationKind(region.kind));
	if (pageBody.length === 0) return [];
	const firstBody = pageBody[0] as LayoutTranslateRegion;
	const lastBody = pageBody[pageBody.length - 1] as LayoutTranslateRegion;

	const context: LayoutTranslateRegion[] = [];
	for (let i = firstIdx - 1; i >= 0; i--) {
		const candidate = regions[i];
		if (!candidate) break;
		if (candidate.pageIndex < pageIndex - 1) break;
		if (candidate.kind === "figure_title" || isPageMarginHeader(candidate)) {
			continue;
		}
		if (
			candidate.pageIndex === pageIndex - 1 &&
			isLayoutParagraphContinuation(candidate, firstBody)
		) {
			context.push(candidate);
		}
		break;
	}
	for (let i = lastIdx + 1; i < regions.length; i++) {
		const candidate = regions[i];
		if (!candidate) break;
		if (candidate.pageIndex > pageIndex + 1) break;
		if (candidate.kind === "figure_title" || isPageMarginHeader(candidate)) {
			continue;
		}
		if (
			candidate.pageIndex === pageIndex + 1 &&
			isLayoutParagraphContinuation(lastBody, candidate)
		) {
			context.push(candidate);
		}
		break;
	}
	return context;
}

/**
 * Group reading-order items into translation units. Captions and page-margin
 * running headers between two body fragments stay their own unit and do not
 * break the chain; mid-page headers do break it. Reflow items chain too, and
 * their boundary-sentence length cap is enforced in `draftChainLayoutSentences`.
 */
export function buildLayoutTranslateChains(
	items: readonly LayoutTranslateItem[],
): LayoutTranslateChain[] {
	const chains: LayoutTranslateChain[] = [];
	let open: LayoutTranslateChain | null = null;
	for (const item of items) {
		if (!isLayoutContinuationKind(item.kind)) {
			chains.push({ members: [item], source: item.source });
			const openLastPage = open?.members.at(-1)?.pageIndex;
			const keepOpenForMarginHeader =
				openLastPage !== undefined &&
				isPageMarginHeader(item) &&
				((item.pageIndex === openLastPage &&
					1 - item.bbox.y - item.bbox.h <= 0.12) ||
					(item.pageIndex === openLastPage + 1 && item.bbox.y <= 0.12));
			// Captions and adjacent-page running headers interrupt the layout, not the paragraph.
			if (item.kind !== "figure_title" && !keepOpenForMarginHeader) {
				open = null;
			}
			continue;
		}
		const last = open?.members.at(-1);
		if (open && last && isLayoutParagraphContinuation(last, item)) {
			const joined = joinContinuationSources(open.source, item.source);
			const usesReflow =
				Boolean(item.reflow) ||
				open.members.some((member) => Boolean(member.reflow));
			if (
				open.members.length < LAYOUT_TRANSLATE_CHAIN_MAX_MEMBERS &&
				(usesReflow || joined.length <= LAYOUT_TRANSLATE_CHAIN_MAX_CHARS)
			) {
				open.members.push(item);
				open.source = joined;
				continue;
			}
		}
		open = { members: [item], source: item.source };
		chains.push(open);
	}
	return chains;
}

const STRONG_BOUNDARY = /[.!?。！？]/;
const WEAK_BOUNDARY = /[,，、;；:：)）]/;

function isBoundaryAt(text: string, pos: number, matcher: RegExp): boolean {
	const ch = text[pos - 1];
	if (!ch || !matcher.test(ch)) return false;
	// Latin punctuation must be followed by a space, so "0.5" is not a boundary.
	if (/[\u3000-\u303f\uff00-\uffef]/.test(ch)) return true;
	const next = text[pos];
	return next === undefined || /\s/.test(next);
}

function findCut(
	text: string,
	target: number,
	min: number,
	max = text.length - 1,
): number {
	const window = Math.max(12, Math.round(text.length * 0.15));
	const lo = Math.max(min, 0);
	const hi = Math.min(max, text.length);
	if (lo >= hi) return lo;
	const start = Math.min(Math.max(target, lo), hi);
	for (const matcher of [STRONG_BOUNDARY, WEAK_BOUNDARY]) {
		for (let d = 0; d <= window; d++) {
			for (const pos of d === 0 ? [start] : [start - d, start + d]) {
				if (pos < lo || pos > hi) continue;
				if (!isBoundaryAt(text, pos, matcher)) continue;
				let cut = pos;
				while (cut < hi && /\s/.test(text[cut] ?? "")) cut += 1;
				if (cut >= lo && cut <= hi && cut > 0 && cut < text.length) return cut;
			}
		}
	}
	for (let d = 0; d <= window; d++) {
		for (const pos of d === 0 ? [start] : [start - d, start + d]) {
			if (pos < lo || pos > hi) continue;
			if (/\s/.test(text[pos] ?? "")) {
				const cut = pos + 1;
				if (cut >= lo && cut <= hi) return cut;
			}
		}
	}
	return start;
}

export type ChainSplitBound = { min: number; max: number };

/**
 * Split one chain's translation back across its members, weighted by each
 * member's source length (a proxy for the box's capacity). Cuts land on
 * sentence, then clause, then word boundaries near the proportional target.
 * Optional per-boundary `bounds` restrict cuts (e.g. to keep reflow tokens
 * inside their owning member).
 */
export function splitChainTranslation(
	translated: string,
	weights: readonly number[],
	bounds?: readonly ChainSplitBound[],
): string[] {
	const text = translated.trim();
	if (weights.length <= 1) return [text];
	const safeWeights = weights.map((w) => Math.max(1, w));
	const total = safeWeights.reduce((sum, w) => sum + w, 0);
	const cuts: number[] = [];
	let acc = 0;
	let prev = 0;
	for (let i = 0; i < safeWeights.length - 1; i++) {
		acc += safeWeights[i] ?? 1;
		const target = Math.round((acc / total) * text.length);
		const bound = bounds?.[i];
		const minCut = bound
			? Math.max(prev, Math.min(bound.min, text.length))
			: Math.max(prev + 1, 1);
		const maxCut = bound
			? Math.max(minCut, Math.min(bound.max, text.length))
			: text.length - 1;
		const cut = findCut(text, target, minCut, maxCut);
		cuts.push(cut);
		prev = cut;
	}
	const slice = (positions: readonly number[]): string[] => {
		const out: string[] = [];
		let start = 0;
		for (const cut of positions) {
			out.push(text.slice(start, cut).trim());
			start = cut;
		}
		out.push(text.slice(start).trim());
		return out;
	};
	const segments = slice(cuts);
	if (segments.every((seg) => seg.length > 0)) return segments;
	if (bounds) return segments;
	// Boundary search collapsed a segment — fall back to proportional cuts.
	const evenCuts: number[] = [];
	let evenAcc = 0;
	for (let i = 0; i < safeWeights.length - 1; i++) {
		evenAcc += safeWeights[i] ?? 1;
		evenCuts.push(
			Math.min(
				text.length,
				Math.max(i + 1, Math.round((evenAcc / total) * text.length)),
			),
		);
	}
	return slice(evenCuts);
}
