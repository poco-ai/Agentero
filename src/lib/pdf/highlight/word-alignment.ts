import type { VisibleSelectionPage } from "@/lib/pdf/layout/visible-selection-rects";
import type { TextSpan } from "@/lib/pdf/layout/word-bounds";
import {
	mergeTightGlyphRects,
	unionRectsAll,
} from "@/lib/pdf/selection-appearance";
import { isDictionaryLookup } from "@/lib/translate/dictionary";
import {
	dictionaryEntriesForContext,
	lookupChineseTerms,
} from "@/lib/translate/lexicon";

// Keep source offsets intact. Do not guess at parts of a longer Latin token.
const token = /[A-Za-z0-9]+(?:[-‐‑'’][A-Za-z0-9]+)*/g;
const han = /\p{Script=Han}/u;
export function sourceTerm(text: string) {
	const term = text.trim();
	return /^[a-z0-9'’‐‑ -]+$/i.test(term) && isDictionaryLookup(term)
		? term
		: "";
}

function dictionaryGlosses(translation: string): string[] {
	return translation
		.replace(/[(（][^()（）]*[)）]/gu, "")
		.split(/[\n,，、;；]/u)
		.flatMap((part) => {
			const gloss = part
				.replace(/^(?:\s*(?:\[[^\]]+\]|[a-z]+\.))+/iu, "")
				.trim();
			if (!/^[\p{Script=Han}]{2,}$/u.test(gloss)) return [];
			return gloss.length > 2 && /[的地]$/u.test(gloss)
				? [gloss, gloss.slice(0, -1)]
				: [gloss];
		});
}

export type TermEntries = Awaited<ReturnType<typeof lookupChineseTerms>>;

function uniqueMatch(text: string, value: string): TextSpan | undefined {
	const start = text.indexOf(value);
	if (start < 0 || text.indexOf(value, start + 1) >= 0) return;
	if (
		!han.test(value) &&
		(/[a-z0-9_]/i.test(text[start - 1] ?? "") ||
			/[a-z0-9_]/i.test(text[start + value.length] ?? ""))
	)
		return;
	return { start, end: start + value.length };
}

/** A repeated term or competing senses in the actual sentence need a hint. */
export function translatedTerm(
	source: string,
	translated: string,
	term: string,
	entries: TermEntries,
): TextSpan | undefined {
	if (!uniqueMatch(source, term)) return;
	if (/^[A-Z][A-Z0-9-]+$/.test(term)) {
		const kept = uniqueMatch(translated, term);
		if (kept) return kept;
	}
	const candidates = dictionaryEntriesForContext(
		entries.get(term) ?? [],
		term,
		source,
	).flatMap((entry) => dictionaryGlosses(entry.translation));
	let found: TextSpan | undefined;
	for (const candidate of new Set(candidates)) {
		if (!translated.includes(candidate)) continue;
		const span = uniqueMatch(translated, candidate);
		if (!span) return;
		if (found && (span.start >= found.end || span.end <= found.start)) return;
		if (!found || span.end - span.start > found.end - found.start) found = span;
	}
	return found;
}

/** Match the complete selection against this sentence's English terms.
 * A Chinese substring does not need a standalone segmentation decision. */
async function originalTerm(
	source: string,
	translated: string,
	selected: string,
): Promise<TextSpan | undefined> {
	if (
		!/^(?:[\p{Script=Han}]{2,16}|[A-Z][A-Z0-9-]+)$/u.test(selected) ||
		!uniqueMatch(translated, selected)
	)
		return;
	if (!han.test(selected)) return uniqueMatch(source, selected);
	const words = [...source.matchAll(token)];
	const terms: string[] = [];
	for (const [i, word] of words.entries()) {
		const next = words[i + 1];
		terms.push(sourceTerm(word[0]));
		if (
			next &&
			/^\s+$/u.test(source.slice(word.index + word[0].length, next.index))
		) {
			terms.push(
				sourceTerm(source.slice(word.index, next.index + next[0].length)),
			);
		}
	}
	const entries = await lookupChineseTerms(terms);
	let found: TextSpan | undefined;
	for (const term of entries.keys()) {
		const span = translatedTerm(source, translated, term, entries);
		if (!span || translated.slice(span.start, span.end) !== selected) continue;
		if (found) return;
		found = uniqueMatch(source, term);
	}
	return found;
}

/** The sentence locator already has exact non-space glyphs. If ligatures or
 * missing glyphs break that correspondence, keep the original sentence hint. */
export async function alignSourceHighlight(visible: VisibleSelectionPage) {
	const pair = visible.sourcePair;
	if (!pair) return;
	const { source, translated, selected, glyphs } = pair;
	const count = (value: string) => Array.from(value.replace(/\s/gu, "")).length;
	if (count(source) !== glyphs.length) return;
	const span = await originalTerm(source, translated, selected);
	if (!span) return;
	const quote = source.slice(span.start, span.end);
	const start = count(source.slice(0, span.start));
	const segmentRects = mergeTightGlyphRects(
		glyphs.slice(start, start + count(quote)),
	);
	const rect = unionRectsAll(segmentRects);
	if (!rect) return;
	return { quote, page: { pageIndex: visible.pageIndex, rect, segmentRects } };
}
