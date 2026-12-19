import { proseMathMatches } from "@/lib/paper/title-math";
import type { ReaderBlock } from "@/lib/pdf/layout/bilingual-reader";
import {
	draftReflowSentences,
	normalizeSentenceKey,
	splitLayoutSentences,
} from "@/lib/pdf/layout/layout-sentences";
import type { LayoutTranslateItem } from "@/lib/pdf/layout/types";
import type { Paragraph } from "@/lib/pdf/reflow/types";

export type { ReaderAnchor } from "./types";

import type { PdfHighlight, ReaderAnchor, ReaderSide } from "./types";

export type ReaderPaint = { start: number; end: number; mark: PdfHighlight };
export type ReaderSentenceSpan = {
	index: number;
	start: number;
	end: number;
	/** True when `index` aligns with the opposite side of the same block. */
	paired: boolean;
};

const READER_TOKEN_RE = /⟪(?:F|S|\/S)\d+⟫/gu;

export function visibleText(value: string) {
	return value.replace(READER_TOKEN_RE, "");
}
export function isReaderAnchor(a: unknown): a is ReaderAnchor {
	if (!a || typeof a !== "object") return false;
	const x = a as ReaderAnchor;
	return (
		(x.side === "source" || x.side === "translation") &&
		Number.isSafeInteger(x.start) &&
		x.start >= 0 &&
		typeof x.quote === "string" &&
		!!x.quote.trim() &&
		typeof x.block === "string" &&
		typeof x.source === "string" &&
		typeof x.before === "string" &&
		typeof x.after === "string"
	);
}
// Prefer surrounding text after a reflow. An ambiguous repeated quote is never guessed.
export function locateQuote(
	text: string,
	quote: string,
	anchor?: ReaderAnchor,
) {
	if (!quote) return;
	const index = text.indexOf(quote);
	if (index < 0) return;
	let start = index;
	if (index !== text.lastIndexOf(quote)) {
		if (!anchor) return;
		const full = anchor.before + quote + anchor.after;
		const at = text.indexOf(full);
		if (at < 0 || at !== text.lastIndexOf(full)) return;
		start = at + anchor.before.length;
	}
	return { start, end: start + quote.length };
}
export function sentenceRanges(
	text: string,
	item: LayoutTranslateItem | undefined,
	side: ReaderSide,
) {
	let cursor = 0;
	return (item?.sentences ?? []).flatMap((s, index) => {
		const quote = visibleText(
			side === "source" ? s.quote : s.display || s.translated,
		).trim();
		if (!quote) return [];
		const start = text.indexOf(quote, cursor);
		if (start < 0) return [];
		cursor = start + quote.length;
		return [
			{
				index,
				start,
				end: cursor,
				source: s.quote,
				translated: visibleText(s.display || s.translated).trim(),
			},
		];
	});
}

function escapeRegExp(value: string) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitSentenceOverlap(block: string, quote: string): string {
	if (!block || !quote) return "";
	if (block.includes(quote)) return quote;
	if (quote.includes(block)) return block;
	for (let len = Math.min(block.length, quote.length); len >= 1; len--) {
		const suffix = block.slice(block.length - len);
		if (
			quote.startsWith(suffix) &&
			(len >= 8 ||
				(quote[len] === " " &&
					/[\s.!?。！？]/u.test(block[block.length - len - 1] ?? "")))
		)
			return suffix;
		const prefix = block.slice(0, len);
		if (
			quote.endsWith(prefix) &&
			(len >= 8 ||
				(quote[quote.length - len - 1] === " " &&
					/[\s.!?。！？]/u.test(block[len] ?? "")))
		)
			return prefix;
	}
	return "";
}

function matchPieceInText(
	text: string,
	cursor: number,
	rawNeedle: string,
	allowSplit: boolean,
): { start: number; end: number } | null {
	const needle = rawNeedle.trim();
	if (!needle) return null;
	const exact = text.indexOf(needle, cursor);
	if (exact >= 0) return { start: exact, end: exact + needle.length };
	const words = needle.split(/\s+/u).filter(Boolean);
	if (words.length > 0) {
		const pattern = new RegExp(words.map(escapeRegExp).join("\\s+"), "gu");
		pattern.lastIndex = cursor;
		const hit = pattern.exec(text);
		if (hit) return { start: hit.index, end: hit.index + hit[0].length };
	}
	if (allowSplit) {
		const overlap = splitSentenceOverlap(
			normalizeSentenceKey(text.slice(cursor)),
			normalizeSentenceKey(needle),
		);
		if (overlap && overlap !== needle) {
			return matchPieceInText(text, cursor, overlap, false);
		}
	}
	return null;
}

function hasUnmatchedText(
	text: string,
	spans: readonly ReaderSentenceSpan[],
): boolean {
	let cursor = 0;
	const nonEmptyGap = (from: number, to: number) =>
		text.slice(from, to).replace(READER_TOKEN_RE, "").replace(/\s+/gu, "")
			.length > 0;
	for (const span of spans) {
		if (nonEmptyGap(cursor, span.start)) return true;
		cursor = span.end;
	}
	return nonEmptyGap(cursor, text.length);
}

function matchPieceList(
	text: string,
	pieces: readonly string[],
): ReaderSentenceSpan[] | null {
	const spans: ReaderSentenceSpan[] = [];
	let cursor = 0;
	for (const [index, piece] of pieces.entries()) {
		const hit = matchPieceInText(text, cursor, piece, false);
		if (!hit) return null;
		spans.push({ index, start: hit.start, end: hit.end, paired: false });
		cursor = hit.end;
	}
	if (!spans.length || hasUnmatchedText(text, spans)) return null;
	return spans;
}

function splitTokenizedTextSpans(text: string): ReaderSentenceSpan[] {
	let visible = "";
	const rawStarts: number[] = [];
	const rawEnds: number[] = [];
	let pos = 0;
	const tokenRe = /⟪(F|S|\/S)(\d+)⟫/gu;
	const pushPlain = (from: number, to: number) => {
		for (let i = from; i < to; i++) {
			visible += text[i];
			rawStarts.push(i);
			rawEnds.push(i + 1);
		}
	};
	for (const token of text.matchAll(tokenRe)) {
		pushPlain(pos, token.index);
		pos = token.index + token[0].length;
		if (token[1] === "F") {
			visible += "\uFFFC";
			rawStarts.push(token.index);
			rawEnds.push(pos);
		}
	}
	pushPlain(pos, text.length);
	if (!visible.trim()) return [];
	const quotes = splitLayoutSentences(visible);
	const spans: ReaderSentenceSpan[] = [];
	let cursor = 0;
	for (const [index, quote] of quotes.entries()) {
		const hit = matchPieceInText(visible, cursor, quote, false);
		if (!hit || hit.end <= hit.start) continue;
		const start = rawStarts[hit.start];
		const end = rawEnds[hit.end - 1];
		if (start === undefined || end === undefined) continue;
		spans.push({ index, start, end, paired: false });
		cursor = hit.end;
	}
	return spans;
}

function splitTextSentenceSpans(
	text: string,
	paragraph?: Paragraph,
): ReaderSentenceSpan[] {
	if (!text.trim()) return [];
	if (paragraph && text === paragraph.protectedText) {
		const drafts = draftReflowSentences(paragraph);
		const matched = matchPieceList(
			text,
			drafts.map((d) => d.source),
		);
		if (matched) return matched;
	}
	if (!text.includes("⟪")) {
		const matched = matchPieceList(text, splitLayoutSentences(text));
		if (matched) return matched;
	}
	return splitTokenizedTextSpans(text);
}

/**
 * Partition one reader line (`source` or `translation`) into raw character
 * spans for sentence hover and double-click selection. Prefers the aligned
 * `item.sentences` indices so source and translation highlight in sync.
 */
export function readerSentenceSpans(
	text: string,
	item: LayoutTranslateItem | undefined,
	side: ReaderSide,
	paragraph?: Paragraph,
): ReaderSentenceSpan[] {
	if (!text.trim()) return [];
	const sentences = item?.sentences;
	if (sentences?.length) {
		const spans: ReaderSentenceSpan[] = [];
		let cursor = 0;
		let allMatched = true;
		for (const [index, s] of sentences.entries()) {
			const candidates =
				side === "translation"
					? [s.display ?? s.translated]
					: text.includes("⟪")
						? [s.source, s.quote]
						: [s.quote, s.source];
			if (!candidates.some((c) => c?.trim())) continue;
			let hit: { start: number; end: number } | null = null;
			for (const candidate of candidates) {
				if (!candidate?.trim()) continue;
				hit = matchPieceInText(
					text,
					cursor,
					candidate,
					side === "source" && Boolean(s.display),
				);
				if (hit) break;
			}
			if (!hit) {
				allMatched = false;
				break;
			}
			spans.push({ index, start: hit.start, end: hit.end, paired: true });
			cursor = hit.end;
		}
		if (allMatched && spans.length > 0 && !hasUnmatchedText(text, spans)) {
			// Older translations can have cached sentence breaks inside a formula.
			if (spans.length > 1) {
				for (const { index, consumed } of proseMathMatches(text)) {
					if (
						spans.some(
							({ start, end }) =>
								(index < start && start < index + consumed) ||
								(index < end && end < index + consumed),
						)
					) {
						return splitTextSentenceSpans(text, paragraph);
					}
				}
			}
			return spans;
		}
	}
	return splitTextSentenceSpans(text, paragraph);
}

export function readerBlockSentences(
	block: Pick<ReaderBlock, "text" | "translation" | "paragraph">,
	item: LayoutTranslateItem | undefined,
): { source: ReaderSentenceSpan[]; translation: ReaderSentenceSpan[] } {
	const source = block.text
		? readerSentenceSpans(block.text, item, "source", block.paragraph)
		: [];
	const translation = block.translation
		? readerSentenceSpans(
				block.translation,
				item,
				"translation",
				block.paragraph,
			)
		: [];
	if (
		source.length === 1 &&
		translation.length === 1 &&
		!source[0].paired &&
		!translation[0].paired
	) {
		return {
			source: [{ ...source[0], paired: true }],
			translation: [{ ...translation[0], paired: true }],
		};
	}
	return { source, translation };
}
export function readerPaints(
	block: ReaderBlock,
	item: LayoutTranslateItem | undefined,
	marks: readonly PdfHighlight[],
	side: ReaderSide,
): ReaderPaint[] {
	const text = visibleText(
		(side === "source" ? block.text : block.translation) ?? "",
	);
	if (!text || !marks.length) return [];
	const source = visibleText(block.text ?? "");
	const box = block.bbox;
	const paints: ReaderPaint[] = [];
	for (const mark of marks) {
		const matching = mark.readerAnchors?.filter((a) => a.block === block.id);
		if (
			!matching?.length &&
			!mark.rects.some(
				(r) =>
					r.x + r.w / 2 >= box.x &&
					r.x + r.w / 2 <= box.x + box.w &&
					r.y + r.h / 2 >= box.y &&
					r.y + r.h / 2 <= box.y + box.h,
			)
		)
			continue;
		const same = matching?.filter((a) => a.side === side);
		if (same?.length) {
			for (const a of same) {
				const hit = locateQuote(text, a.quote, a);
				if (hit) paints.push({ ...hit, mark });
			}
			continue;
		}
		for (const quote of matching?.length
			? matching.map((a) => a.source)
			: [mark.quote]) {
			const hit = locateQuote(source, visibleText(quote).trim());
			if (!hit) continue;
			if (side === "source") {
				paints.push({ ...hit, mark });
				continue;
			}
			const pairs = sentenceRanges(source, item, "source").filter(
				(s) => hit.start < s.end && hit.end > s.start,
			);
			for (const pair of pairs) {
				const mapped = locateQuote(text, pair.translated);
				if (mapped) paints.push({ ...mapped, mark });
			}
		}
	}
	return paints;
}
