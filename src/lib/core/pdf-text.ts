/**
 * Adobe's private-use codes for the pieces of a tall bracket. The top piece
 * stands for the bracket; the middle and bottom pieces add nothing.
 */
const BRACKET_TOPS: Record<string, string> = {
	"\uF8EB": "(",
	"\uF8F6": ")",
	"\uF8EE": "[",
	"\uF8F9": "]",
	"\uF8F1": "{",
	"\uF8FC": "}",
};

const PIECE_RE = /[\uF8E5-\uF8E7\uF8EB-\uF8FE]/g;
/** Control characters other than whitespace. */
const CONTROL_RE = /[^\P{Cc}\t\n\r]/gu;

/**
 * Whether text holds a glyph that only math fonts leave like this: a piece of a
 * tall bracket, or one without a Unicode value.
 */
export function hasMathFontGlyph(text: string): boolean {
	return text.search(PIECE_RE) >= 0 || text.search(CONTROL_RE) >= 0;
}

/**
 * PDF text for people and prompts. TeX math fonts leave glyphs without a
 * Unicode value; PDFium then returns the font's own code, which reads as a
 * control character and paints as an empty box. The same code means different
 * glyphs in different fonts, so those are dropped, not guessed. A space takes
 * their place: "a−b" with a lost minus must not become "ab".
 *
 * Saved marks keep the raw text: it is what finds the passage again.
 */
export function cleanPdfText(text: string): string {
	const cleaned = text
		.replace(PIECE_RE, (glyph) => BRACKET_TOPS[glyph] ?? "")
		.replace(CONTROL_RE, " ");
	return cleaned === text ? text : cleaned.replace(/ {2,}/g, " ").trim();
}
