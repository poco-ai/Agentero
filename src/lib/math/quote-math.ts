/**
 * Math inside a quoted passage: split it into text and formula segments, and
 * cap it without cutting a formula.
 */
import { getKatexHtml } from "@/lib/math/katex-cache";
import { proseMathMatches } from "@/lib/math/title-math";

export type QuoteMathSegment =
	| { kind: "text"; value: string }
	| {
			kind: "math";
			tex: string;
			display: boolean;
			/** The formula as it was written, delimiters included. */
			source: string;
	  };

/** Environments KaTeX renders on their own, without `$$` around them. */
const MATH_ENVIRONMENT_RE =
	/^\\begin\{(equation|align|alignat|gather)(\*?)\}[\s\S]*\\end\{\1\2\}$/;

/** `$HOME/bin:$PATH`: a name or separator that leads into the next variable. */
const SHELL_BODY_RE = /^\{\w+\}$|[:/"'=@.,;]$|^[A-Z_]{2,}\w*[:/]/;
/** `$20 item and 30$`: an amount, then words. TeX words follow a backslash. */
const AMOUNT_RE =
	/^\d(?![\s\S]*[\\^_=<>])[\s\S]*(?:\p{Script=Han}|\s\p{L}{2,})/u;

/** Whether delimiters that pair up were typed for something else. */
function isLiteral(text: string, index: number, body: string, end: number) {
	const before = text[index - 1] ?? "";
	const after = text.slice(end, end + 2);
	if (text[index] === "\\") {
		// A regular expression escapes its groups: '\(foo\)', s/\(foo\)/bar/.
		const regex =
			/["'`^]/.test(before) ||
			/^["'`*$](?!\w)/.test(after) ||
			(before === "/" && after.startsWith("/"));
		return regex && !/\\[A-Za-z]{2,}|^\s*\p{L}\s*$/u.test(body);
	}
	if (text.startsWith("$$", index)) return false;
	return (
		(/^[\w{(]/.test(after) && SHELL_BODY_RE.test(body)) || AMOUNT_RE.test(body)
	);
}

/**
 * Math spans of a quote. A quote can hold any text, code included, so this is
 * stricter than the reader, which only sees papers.
 */
function* quoteMathMatches(text: string) {
	for (const match of proseMathMatches(text)) {
		const { index, body, consumed } = match;
		if (!isLiteral(text, index, body, index + consumed)) yield match;
	}
}

/**
 * Split a quote at its math delimiters. Currency, shell variables, escaped
 * brackets of a regular expression and unclosed `$` stay text.
 *
 * `source` marks a quote taken from a source editor. Its delimiters are the
 * content the reader selected, so only a selection that is exactly one formula
 * counts as math.
 */
export function quoteMathSegments(
	text: string,
	options?: { source?: boolean },
): QuoteMathSegment[] {
	const whole = text.trim();
	if (MATH_ENVIRONMENT_RE.test(whole)) {
		return [{ kind: "math", tex: whole, display: true, source: whole }];
	}
	const segments: QuoteMathSegment[] = [];
	let cursor = 0;
	for (const { index, body, consumed } of quoteMathMatches(text)) {
		if (index > cursor) {
			segments.push({ kind: "text", value: text.slice(cursor, index) });
		}
		segments.push({
			kind: "math",
			tex: body.trim(),
			display: text.startsWith("$$", index) || text.startsWith("\\[", index),
			source: text.slice(index, index + consumed),
		});
		cursor = index + consumed;
	}
	if (cursor < text.length) {
		segments.push({ kind: "text", value: text.slice(cursor) });
	}
	if (options?.source) {
		const solid = segments.filter(
			(segment) => segment.kind === "math" || segment.value.trim(),
		);
		if (solid.length !== 1 || solid[0].kind !== "math") {
			return [{ kind: "text", value: text }];
		}
	}
	return segments;
}

/**
 * TeX bodies of a layout provider's formula text, or null when it is not TeX.
 * Providers send the same formula bare, in `$$`, or in `\[`; some only return
 * the flattened glyphs, which must not be presented as LaTeX.
 */
export function formulaTexFromText(text: string | undefined): string[] | null {
	const trimmed = text?.trim();
	if (!trimmed) return null;
	const segments = quoteMathSegments(trimmed);
	const tex = segments.flatMap((segment) =>
		segment.kind === "math" ? [segment.tex] : [],
	);
	if (tex.length > 0) {
		const outside = segments.some(
			(segment) =>
				segment.kind === "text" && /[\p{L}\p{N}]/u.test(segment.value),
		);
		return outside ? null : tex;
	}
	if (trimmed.includes("$")) return null;
	return /\\[a-zA-Z]+|[_^]\s*\{/.test(trimmed) ? [trimmed] : null;
}

/** `$$` blocks. A blank line would end the block in Markdown, so drop them. */
export function displayMathMarkdown(tex: readonly string[]): string {
	return tex
		.map((body) => `$$\n${body.trim().replace(/\n\s*\n/g, "\n")}\n$$`)
		.join("\n\n");
}

/**
 * Cut to `max` characters. A cut inside a formula moves back to its opening
 * delimiter, so the result can be empty when the first formula is too long.
 */
export function capQuoteMath(text: string, max: number): string {
	if (text.length <= max) return text;
	for (const { index, consumed } of quoteMathMatches(text)) {
		if (index >= max) break;
		if (index + consumed > max) return text.slice(0, index).trimEnd();
	}
	return text.slice(0, max);
}

/** KaTeX HTML, or null when it cannot render `tex`. Never error markup. */
export function quoteMathHtml(tex: string, display: boolean): string | null {
	let body = tex.replace(/\\label\s*\{[^{}]*\}/g, "");
	// An equation number is only legal, and only useful, in display mode.
	if (!display) {
		body = body.replace(/\\tag\*?\s*\{[^{}]*\}|\\(?:nonumber|notag)\b/g, "");
	}
	if (!body.trim()) return null;
	try {
		return getKatexHtml(body, {
			displayMode: display,
			// MathML carries the TeX that a copy of the rendered formula puts back.
			output: "htmlAndMathml",
			strict: "ignore",
			throwOnError: true,
			trust: false,
		});
	} catch {
		return null;
	}
}
