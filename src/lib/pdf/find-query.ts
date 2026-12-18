/**
 * Text fragments the PDF find bar can actually match. A whole sentence rarely
 * survives the text layer's line breaks and hyphenation, and rendered cite
 * markers are not part of the page text, so callers search a leading window
 * instead of the sentence they display.
 */

/** Longest fragment handed to the find bar. */
const MAX_CHARS = 60;
/** Most words in a fragment; long enough to be specific, short enough to match. */
const MAX_WORDS = 8;
/** Shorter fragments match everywhere and prove nothing. */
const MIN_CHARS = 8;

/**
 * A short leading fragment of `text`. `stripCiteMarkers` drops bracketed cite
 * markers (`[12]`, `[openseg; zsseg]`), which the page renders but does not
 * carry in its text layer.
 */
export function findQueryFragment(
	text: string,
	options?: { stripCiteMarkers?: boolean },
): string | null {
	const source = options?.stripCiteMarkers
		? text.replace(/\[[^\]]*\]/g, " ")
		: text;
	const normalized = source.replace(/\s+/g, " ").trim();
	if (!normalized) return null;
	let query = "";
	for (const word of normalized.split(" ")) {
		const next = query ? `${query} ${word}` : word;
		if (next.length > MAX_CHARS) break;
		query = next;
		if (query.split(" ").length >= MAX_WORDS) break;
	}
	// A removed marker leaves " ." behind, which never occurs on the page.
	const cleaned = query
		.replace(/\s+([.,;:!?])/g, "$1")
		.replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, "");
	return cleaned.length >= MIN_CHARS ? cleaned : null;
}

/** Fragment for an in-text claim sentence in the paper being read. */
export function claimFindQuery(sentence: string): string | null {
	return findQueryFragment(sentence, { stripCiteMarkers: true });
}

/** Fragment for a passage quoted verbatim from the cited paper. */
export function evidenceFindQuery(passage: string): string | null {
	return findQueryFragment(passage);
}
