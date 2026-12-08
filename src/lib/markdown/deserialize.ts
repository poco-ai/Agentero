/**
 * Markdown → Plate deserialize prep.
 *
 * 1. Normalize TeX math delimiters (`\[…\]` / `\(…\)`, single-line `$$…$$`)
 *    to the dollar forms `remark-math` parses, recording the original
 *    delimiter so saving writes it back.
 * 2. Preserve extra blank lines that CommonMark would otherwise collapse.
 * 3. Prevent an unclosed block-math fence from consuming the rest of a document.
 * 4. Escape a `<` that MDX would treat as a tag, except the HTML the editor
 *    actually supports. `remarkMdx` tokenizes every `<name>`, and Plate's
 *    recovery then drops the rest of the document (#533 and the same failure
 *    on placeholder tags such as `<input>` / `<Constraints>`).
 * 5. Keep CommonMark angle-bracket destinations (`![alt](<path>)`) literal.
 *    Their `<` opens a destination, not a tag, so remark resolves the url
 *    itself and the source text stays as the author wrote it.
 */

import {
	findAngleDestinations,
	protectAngleDestinations,
} from "@/lib/markdown/angle-destination";
import {
	normalizeNoteMarkdownMath,
	unescapeMathEntities,
} from "@/lib/markdown/math-normalize";

/** Matches Plate's empty-paragraph serialize placeholder. */
const BLANK_PARAGRAPH_PLACEHOLDER = "\u200B";

/**
 * `remark` / CommonMark collapse 2+ blank lines between blocks into one break.
 * Plate keeps extra empty paragraphs on disk as ZWSP-only lines; rewrite raw
 * extra blanks into that shape before deserialize so external edits and
 * Agent writes round-trip with the same spacing.
 *
 * Skips fenced code and `$$` math blocks. Already-placeholder lines are left
 * alone so Agentero-saved files are not double-wrapped.
 */
export function preserveExtraBlankLines(source: string): string {
	const lines = source.split("\n");
	const kinds = classifyLines(source);
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";
		// Blanks inside code or math are part of that literal, not paragraphs.
		if (kinds[i]?.kind !== "text" || !isCollapsibleBlankLine(line)) {
			out.push(line);
			i += 1;
			continue;
		}

		let j = i;
		while (
			j < lines.length &&
			kinds[j]?.kind === "text" &&
			isCollapsibleBlankLine(lines[j] ?? "")
		) {
			j += 1;
		}
		const blankCount = j - i;
		if (blankCount <= 1) {
			for (let k = i; k < j; k += 1) out.push(lines[k] ?? "");
		} else {
			// One blank separates blocks; each extra blank → empty paragraph.
			out.push("");
			for (let extra = 0; extra < blankCount - 1; extra += 1) {
				out.push(BLANK_PARAGRAPH_PLACEHOLDER);
				out.push("");
			}
		}
		i = j;
	}

	return out.join("\n");
}

/** Empty / whitespace-only; ZWSP placeholders count as content. */
function isCollapsibleBlankLine(line: string): boolean {
	return line.replace(/\r$/, "").trim() === "";
}

/**
 * Flow-math indent micromark allows past the container prefix. Four spaces at
 * the root is an indented code block, not a fence (`    $$`).
 */
const MATH_FENCE_INDENT = 3;

/**
 * List columns are measured from the end of the line's blockquote prefix, so
 * ` > - $$` and `>   x` (prefixes of different widths) compare correctly.
 */
type ListFrame = {
	markerColumn: number;
	contentColumn: number;
	quoteDepth: number;
};
type PrevBlock = "blank" | "list" | "paragraph" | "other";
type ClassifiedLine = {
	kind: "code" | "math" | "text";
	/** Source offset of `$$` when this line opens or closes flow math. */
	fenceOffset?: number;
	/** Opener that reached a container end or EOF without a closer. */
	unclosed?: boolean;
};
type MathContext = {
	quoteDepth: number;
	lists: ListFrame[];
	openIndex: number;
};
type CodeFenceState = {
	character: string;
	length: number;
	quoteDepth: number;
	lists: ListFrame[];
};

/** Indented code block: container prefix it belongs to, and whether it is open. */
type IndentedCodeState = { quoteDepth: number; lists: ListFrame[] };

/**
 * Classify each line as code, flow math, or text.
 *
 * Flow math follows micromark: a `$$` fence may sit behind a blockquote
 * prefix and, inside a list item, behind that item's content indent plus up
 * to three more spaces. An unclosed fence ends when its container ends (a
 * list item or blockquote), matching remark instead of swallowing the rest
 * of the note. Root fences still run to EOF so `escapeUnclosedBlockMath` can
 * disarm them.
 */
function classifyLines(source: string): ClassifiedLine[] {
	const lines = source.split("\n");
	const out: ClassifiedLine[] = [];
	let lists: ListFrame[] = [];
	let codeFence: CodeFenceState | null = null;
	let indentedCode: IndentedCodeState | null = null;
	let inMath = false;
	let mathCtx: MathContext | null = null;
	let prev: PrevBlock = "blank";
	let offset = 0;

	const markUnclosed = () => {
		if (!mathCtx) return;
		const opener = out[mathCtx.openIndex];
		if (opener) opener.unclosed = true;
		mathCtx = null;
		inMath = false;
	};

	for (const line of lines) {
		const logical = line.endsWith("\r") ? line.slice(0, -1) : line;
		const push = (entry: ClassifiedLine) => {
			out.push(entry);
			offset += line.length + 1;
		};

		if (inMath && mathCtx) {
			if (continuesMath(logical, mathCtx)) {
				const fenceAt = fenceDollarIndex(
					logical,
					mathCtx.lists,
					mathCtx.quoteDepth,
				);
				if (fenceAt !== null) {
					inMath = false;
					mathCtx = null;
					push({ kind: "math", fenceOffset: offset + fenceAt });
				} else {
					push({ kind: "math" });
				}
				continue;
			}
			markUnclosed();
		}

		if (codeFence) {
			const quoted = stripAllQuotes(logical);
			const inContainer =
				quoted.depth >= codeFence.quoteDepth &&
				withinLists(quoted, codeFence.lists);
			const found = codeFenceMarker(quoted.rest, codeFence.lists, true);
			const closes =
				inContainer &&
				found !== null &&
				quoted.depth === codeFence.quoteDepth &&
				found.character === codeFence.character &&
				found.length >= codeFence.length;
			if (closes) {
				codeFence = null;
				prev = "other";
				push({ kind: "code" });
				continue;
			}
			if (logical.trim() === "" || inContainer) {
				prev = "other";
				push({ kind: "code" });
				continue;
			}
			// The container ended, so the fence ended with it; re-read this line.
			codeFence = null;
		}

		if (indentedCode) {
			const quoted = stripAllQuotes(logical);
			if (logical.trim() === "") {
				push({ kind: "code" });
				continue;
			}
			if (
				quoted.depth >= indentedCode.quoteDepth &&
				withinLists(quoted, indentedCode.lists) &&
				leadingSpaces(quoted.rest) >= containerIndent(indentedCode.lists) + 4
			) {
				push({ kind: "code" });
				continue;
			}
			indentedCode = null;
		}

		if (logical.trim() === "") {
			prev = "blank";
			push({ kind: "text" });
			continue;
		}

		lists = popClosedLists(lists, logical);
		const openedBefore = readOpeningCodeFence(logical, lists);
		if (openedBefore) {
			codeFence = openedBefore;
			prev = "other";
			push({ kind: "code" });
			continue;
		}

		const peeked = updateLists(logical, lists, prev);
		const markerOnLine = peeked.kind === "list";
		const fenceLists = markerOnLine ? peeked.lists : lists;
		if (markerOnLine) {
			const openedInItem = readOpeningCodeFence(logical, fenceLists, true);
			if (openedInItem) {
				lists = fenceLists;
				codeFence = openedInItem;
				prev = "other";
				push({ kind: "code" });
				continue;
			}
		}
		if (
			(prev === "blank" || prev === "other") &&
			isIndentedCodeLine(logical, fenceLists)
		) {
			lists = fenceLists;
			indentedCode = {
				quoteDepth: stripAllQuotes(logical).depth,
				lists: fenceLists.map((frame) => ({ ...frame })),
			};
			prev = "other";
			push({ kind: "code" });
			continue;
		}
		const fenceAt = fenceDollarIndex(
			logical,
			fenceLists,
			undefined,
			markerOnLine,
		);
		if (fenceAt !== null) {
			lists = fenceLists;
			mathCtx = {
				quoteDepth: stripAllQuotes(logical).depth,
				lists: lists.map((frame) => ({ ...frame })),
				openIndex: out.length,
			};
			inMath = true;
			prev = "other";
			push({ kind: "math", fenceOffset: offset + fenceAt });
			continue;
		}

		lists = peeked.lists;
		prev = peeked.kind;
		push({ kind: "text" });
	}
	markUnclosed();
	return out;
}

function continuesMath(logical: string, ctx: MathContext): boolean {
	const stripped = stripQuoteDepth(logical, ctx.quoteDepth);
	if (!stripped) return false;
	if (ctx.lists.length === 0) return true;
	if (stripped.rest.trim() === "") return true;
	const indent = leadingSpaces(stripped.rest);
	const top = ctx.lists[ctx.lists.length - 1];
	return top !== undefined && indent >= top.contentColumn;
}

/**
 * Index of a flow-math `$$` on this line, or null when the line is not a fence.
 * `markerOnLine` means this line just opened a list item, so the fence is the
 * item content after the marker rather than the whole line.
 */
function fenceDollarIndex(
	logical: string,
	lists: readonly ListFrame[],
	quoteDepth?: number,
	markerOnLine = false,
): number | null {
	const quoted = stripAllQuotes(logical);
	if (quoteDepth !== undefined && quoted.depth !== quoteDepth) return null;
	let rest = quoted.rest;
	let column = 0;
	if (markerOnLine) {
		const top = lists[lists.length - 1];
		if (!top) return null;
		const relative = top.contentColumn;
		if (relative < 0 || relative > rest.length) return null;
		rest = rest.slice(relative);
		column = top.contentColumn;
	}
	const indent = leadingSpaces(rest);
	const after = rest.slice(indent);
	if (!/^\$\$[ \t]*$/.test(after)) return null;
	const dollarColumn = column + indent;
	if (lists.length === 0) {
		return indent > MATH_FENCE_INDENT ? null : quoted.offset + dollarColumn;
	}
	const top = lists[lists.length - 1];
	if (!top || dollarColumn < top.contentColumn) return null;
	if (dollarColumn - top.contentColumn > MATH_FENCE_INDENT) return null;
	return quoted.offset + dollarColumn;
}

/** Column where container content starts, relative to the blockquote prefix. */
function containerIndent(lists: readonly ListFrame[]): number {
	return lists[lists.length - 1]?.contentColumn ?? 0;
}

/** True when the line still sits inside every list in `lists`. */
function withinLists(
	quoted: { rest: string; depth: number },
	lists: readonly ListFrame[],
): boolean {
	const top = lists[lists.length - 1];
	if (!top) return true;
	if (quoted.rest.trim() === "") return true;
	return (
		quoted.depth >= top.quoteDepth &&
		leadingSpaces(quoted.rest) >= top.contentColumn
	);
}

/**
 * A code fence after the blockquote prefix and any list content indent,
 * indented at most three spaces further. A closing fence may be followed only
 * by spaces or tabs; an opening fence may carry an info string.
 */
function codeFenceMarker(
	rest: string,
	lists: readonly ListFrame[] = [],
	closing = false,
): { character: string; length: number } | null {
	const content = containerIndent(lists);
	const indent = leadingSpaces(rest);
	if (indent < content) return null;
	if (indent - content > MATH_FENCE_INDENT) return null;
	const after = rest.slice(indent);
	const marker = /^(`{3,}|~{3,})/.exec(after)?.[1];
	if (!marker?.[0]) return null;
	if (closing && after.slice(marker.length).trim() !== "") return null;
	return { character: marker[0], length: marker.length };
}

function readOpeningCodeFence(
	logical: string,
	lists: readonly ListFrame[],
	markerOnLine = false,
): CodeFenceState | null {
	const quoted = stripAllQuotes(logical);
	let rest = quoted.rest;
	if (markerOnLine) {
		const top = lists[lists.length - 1];
		if (!top || top.contentColumn > rest.length) return null;
		rest = rest.slice(top.contentColumn);
	}
	const marker = codeFenceMarker(rest, markerOnLine ? [] : lists);
	if (!marker) return null;
	return {
		...marker,
		quoteDepth: quoted.depth,
		lists: lists.map((frame) => ({ ...frame })),
	};
}

/** Indented code: four spaces past the container content, after a blank line or block. */
function isIndentedCodeLine(
	logical: string,
	lists: readonly ListFrame[],
): boolean {
	const quoted = stripAllQuotes(logical);
	const content = containerIndent(lists);
	const indent = leadingSpaces(quoted.rest);
	if (quoted.rest.trim() === "") return false;
	return indent >= content + 4;
}

function popClosedLists(
	lists: readonly ListFrame[],
	logical: string,
): ListFrame[] {
	const quoted = stripAllQuotes(logical);
	if (quoted.rest.trim() === "") return [...lists];
	const absolute = leadingSpaces(quoted.rest);
	const next = [...lists];
	while (next.length > 0) {
		const top = next[next.length - 1];
		if (
			!top ||
			(quoted.depth >= top.quoteDepth && absolute >= top.contentColumn)
		)
			break;
		next.pop();
	}
	return next;
}

function updateLists(
	logical: string,
	lists: readonly ListFrame[],
	prev: PrevBlock,
): { lists: ListFrame[]; kind: "list" | "paragraph" | "other" } {
	const quoted = stripAllQuotes(logical);
	const indent = leadingSpaces(quoted.rest);
	const after = quoted.rest.slice(indent);
	const absolute = indent;
	const next = [...lists];
	const startedInList = next.length > 0;
	while (next.length > 0) {
		const top = next[next.length - 1];
		if (
			!top ||
			(quoted.depth >= top.quoteDepth && absolute >= top.contentColumn)
		)
			break;
		next.pop();
	}
	const marker = parseListMarker(after);
	if (marker) {
		const parent = next[next.length - 1];
		const parentContent = parent ? parent.contentColumn : 0;
		const relative = absolute - parentContent;
		const markerText = after.slice(0, marker.markerWidth);
		const sibling = parent !== undefined && absolute === parent.markerColumn;
		if (
			relative >= 0 &&
			relative <= MATH_FENCE_INDENT &&
			(prev !== "paragraph" ||
				startedInList ||
				canInterruptParagraph(markerText))
		) {
			if (sibling) next.pop();
			next.push({
				markerColumn: absolute,
				contentColumn: absolute + marker.markerWidth + marker.padding,
				quoteDepth: quoted.depth,
			});
			return { lists: next, kind: "list" };
		}
	}
	if (isOtherBlock(quoted.rest)) return { lists: next, kind: "other" };
	return { lists: next, kind: "paragraph" };
}

function parseListMarker(
	after: string,
): { markerWidth: number; padding: number } | null {
	const match = /^([-+*]|\d{1,9}[.)])/.exec(after);
	const marker = match?.[1];
	if (!marker) return null;
	const rest = after.slice(marker.length);
	if (rest.length === 0) return { markerWidth: marker.length, padding: 1 };
	if (rest[0] !== " " && rest[0] !== "\t") return null;
	let spaces = 0;
	while (rest[spaces] === " ") spaces += 1;
	if (spaces === 0 || spaces > 4 || rest[spaces] === "\t") {
		return { markerWidth: marker.length, padding: 1 };
	}
	return { markerWidth: marker.length, padding: spaces };
}

function canInterruptParagraph(marker: string): boolean {
	return (
		marker === "-" ||
		marker === "+" ||
		marker === "*" ||
		marker === "1." ||
		marker === "1)"
	);
}

function isOtherBlock(rest: string): boolean {
	return /^(?: {0,3}#{1,6}(?:[ \t]|$)| {0,3}(?:`{3,}|~{3,})| {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$)/.test(
		rest,
	);
}

function leadingSpaces(text: string): number {
	let count = 0;
	while (text[count] === " ") count += 1;
	return count;
}

/** Strip exactly `depth` blockquote markers. `depth` 0 returns the line. */
function stripQuoteDepth(
	line: string,
	depth: number,
): { rest: string; offset: number } | null {
	let offset = 0;
	for (let count = 0; count < depth; count += 1) {
		let index = offset;
		let spaces = 0;
		while (spaces < 4 && line[index] === " ") {
			spaces += 1;
			index += 1;
		}
		if (line[index] !== ">") return null;
		index += 1;
		if (line[index] === " " || line[index] === "\t") index += 1;
		offset = index;
	}
	return { rest: line.slice(offset), offset };
}

function stripAllQuotes(line: string): {
	rest: string;
	offset: number;
	depth: number;
} {
	let depth = 0;
	let offset = 0;
	while (true) {
		const next = stripQuoteDepth(line.slice(offset), 1);
		if (!next) break;
		offset += next.offset;
		depth += 1;
	}
	return { rest: line.slice(offset), offset, depth };
}

/**
 * A line that would end the paragraph `$…$` is open in, so the dollars are
 * not one math span. Checked after the opener's blockquote prefix is removed.
 */
const MATH_TEXT_INTERRUPT =
	/^ {0,3}(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|>|<(?:[A-Za-z!?/]|!--)|[-+*](?:[ \t]|$)|1[.)](?:[ \t]|$)|(?:=+|-+)[ \t]*$|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/;

function interruptsMathText(line: string, quoteDepth: number): boolean {
	const logical = line.endsWith("\r") ? line.slice(0, -1) : line;
	if (logical.trim() === "") return true;
	const stripped = stripQuoteDepth(logical, quoteDepth);
	if (!stripped) {
		// Fewer `>` markers than the opener: a lazy continuation unless the
		// line starts a block of its own after the markers it does have.
		const lazy = stripAllQuotes(logical);
		if (lazy.depth >= quoteDepth) return true;
		return startsParagraphInterrupt(lazy.rest);
	}
	// A deeper blockquote on the next line is a new block.
	if (stripAllQuotes(stripped.rest).depth > 0) return true;
	return startsParagraphInterrupt(stripped.rest);
}

/** Block starts that end the paragraph an inline `$…$` is open in. */
function startsParagraphInterrupt(rest: string): boolean {
	if (MATH_TEXT_INTERRUPT.test(rest)) return true;
	// A heading right after a list marker (`- # Title`) is still a heading.
	const marker = parseListMarker(rest.slice(leadingSpaces(rest)));
	if (!marker) return false;
	const afterMarker = rest
		.slice(leadingSpaces(rest))
		.slice(marker.markerWidth + marker.padding);
	return ATX_HEADING.test(afterMarker);
}

/** ATX heading. Its phrasing content ends at the newline. */
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;

/** ATX heading, optionally right after one list marker (`- # Title`). */
function isHeadingContent(rest: string): boolean {
	if (ATX_HEADING.test(rest)) return true;
	const body = rest.slice(leadingSpaces(rest));
	const marker = parseListMarker(body);
	if (!marker) return false;
	return ATX_HEADING.test(body.slice(marker.markerWidth + marker.padding));
}

type SourceLine = {
	start: number;
	end: number;
	depth: number;
	heading: boolean;
};

/** Line bounds, blockquote depth, and heading-ness, each computed once. */
function indexSourceLines(source: string): SourceLine[] {
	const lines: SourceLine[] = [];
	let start = 0;
	while (start <= source.length) {
		const newline = source.indexOf("\n", start);
		const end = newline === -1 ? source.length : newline;
		const text = source.slice(start, end);
		const logical = text.endsWith("\r") ? text.slice(0, -1) : text;
		const depth = stripAllQuotes(logical).depth;
		const stripped = stripQuoteDepth(logical, depth);
		lines.push({
			start,
			end,
			depth,
			heading: stripped !== null && isHeadingContent(stripped.rest),
		});
		if (newline === -1) break;
		start = newline + 1;
	}
	return lines;
}

/**
 * Closing offset of a math-text span, or -1 when remark would not parse it.
 * The opener is `sizeOpen` dollars; `contentStart` is just after them. A
 * closer must be the same number of dollars, inside the same inline block.
 * Blank lines and block starts end a paragraph. An ATX heading is its own
 * block, so its dollars do not pair with the next line.
 */
function findMathTextEnd(
	source: string,
	contentStart: number,
	sizeOpen: number,
	blocked: Uint8Array,
	openQuoteDepth: number,
	headingLine: boolean,
): number {
	let index = contentStart;
	while (index < source.length) {
		if (blocked[index]) return -1;
		const char = source[index];
		if (char === "\n") {
			if (headingLine) return -1;
			const nextStart = index + 1;
			const nextEnd = source.indexOf("\n", nextStart);
			const nextLine = source.slice(
				nextStart,
				nextEnd === -1 ? source.length : nextEnd,
			);
			if (interruptsMathText(nextLine, openQuoteDepth)) return -1;
			index += 1;
			continue;
		}
		if (char === "$") {
			let size = 0;
			while (
				index + size < source.length &&
				source[index + size] === "$" &&
				!blocked[index + size]
			) {
				size += 1;
			}
			if (size === sizeOpen) return index + size;
			index += size;
			continue;
		}
		index += 1;
	}
	return -1;
}

/**
 * End offset of the inline code span opening at `index`, or -1. Code spans may
 * cross single newlines inside one paragraph, but not a blank line or a line
 * that starts a new block. The closing backtick run must match the opener.
 */
function findInlineCodeEnd(
	source: string,
	index: number,
	lines: readonly SourceLine[],
): number {
	let openLength = 0;
	while (source[index + openLength] === "`") openLength += 1;
	let cursor = index + openLength;
	while (cursor < source.length) {
		const char = source[cursor];
		if (char === "\n") {
			const nextStart = cursor + 1;
			const nextEnd = source.indexOf("\n", nextStart);
			const nextLine = source.slice(
				nextStart,
				nextEnd === -1 ? source.length : nextEnd,
			);
			const depth = lineDepthAt(lines, cursor);
			if (interruptsMathText(nextLine, depth)) return -1;
			cursor += 1;
			continue;
		}
		if (char === "`") {
			let run = 0;
			while (source[cursor + run] === "`") run += 1;
			if (run === openLength) return cursor + run;
			cursor += run;
			continue;
		}
		cursor += 1;
	}
	return -1;
}

function lineDepthAt(lines: readonly SourceLine[], index: number): number {
	for (const line of lines) {
		if (index >= line.start && index <= line.end) return line.depth;
	}
	return 0;
}

function maskInlineLiterals(
	source: string,
	all: Uint8Array,
	math: Uint8Array,
): void {
	const lines = indexSourceLines(source);
	let lineIndex = 0;
	let index = 0;
	while (index < source.length) {
		while (
			lineIndex < lines.length - 1 &&
			index > (lines[lineIndex]?.end ?? -1)
		) {
			lineIndex += 1;
		}
		const line = lines[lineIndex];
		if (all[index] || !line) {
			index += 1;
			continue;
		}
		const char = source[index];
		if (char === "$" && !isEscaped(source, index)) {
			let size = 0;
			while (
				index + size < source.length &&
				source[index + size] === "$" &&
				!all[index + size]
			) {
				size += 1;
			}
			const end = findMathTextEnd(
				source,
				index + size,
				size,
				all,
				line.depth,
				line.heading,
			);
			if (end !== -1) {
				all.fill(1, index, end);
				math.fill(1, index, end);
				index = end;
				continue;
			}
			index += size;
			continue;
		}
		if (char === "`") {
			const end = findInlineCodeEnd(source, index, lines);
			if (end !== -1) {
				all.fill(1, index, end);
				index = end;
				continue;
			}
		}
		index += 1;
	}
}

function literalRegions(source: string): { all: Uint8Array; math: Uint8Array } {
	const all = new Uint8Array(source.length);
	const math = new Uint8Array(source.length);
	const lines = source.split("\n");
	const classified = classifyLines(source);
	let offset = 0;
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const lineEnd = offset + line.length;
		const kind = classified[index]?.kind;
		if (kind === "code" || kind === "math") {
			all.fill(1, offset, lineEnd);
			if (kind === "math") math.fill(1, offset, lineEnd);
		}
		offset = lineEnd + 1;
	}
	maskInlineLiterals(source, all, math);
	return { all, math };
}

/** Restore `{` / `<` inside math that a previous load saved as entities. */
function unescapeMathRegions(source: string): string {
	if (
		!source.includes("&#123;") &&
		!source.includes("&#125;") &&
		!source.includes("&lt;")
	) {
		return source;
	}
	const math = literalRegions(source).math;
	let out = "";
	let last = 0;
	let changed = false;
	for (const match of source.matchAll(/&#123;|&#125;|&lt;/g)) {
		const start = match.index ?? 0;
		const entity = match[0];
		const end = start + entity.length;
		let inside = true;
		for (let cursor = start; cursor < end; cursor += 1) {
			if (math[cursor] !== 1) {
				inside = false;
				break;
			}
		}
		if (!inside) continue;
		changed = true;
		out += source.slice(last, start);
		out += unescapeMathEntities(entity);
		last = end;
	}
	return changed ? out + source.slice(last) : source;
}

/**
 * `remark-math` treats a standalone `$$` as a block fence. When its closing
 * fence is missing, the parser puts the following Markdown into the equation
 * until the container ends. Escape each opener that never met a closer —
 * including one whose list or blockquote ended first — and leave later
 * balanced fences alone.
 */
function escapeUnclosedBlockMath(source: string): string {
	const offsets = classifyLines(source).flatMap((line) =>
		line.unclosed && line.fenceOffset !== undefined ? [line.fenceOffset] : [],
	);
	if (offsets.length === 0) return source;
	let out = source;
	for (const dollarOffset of [...offsets].sort((a, b) => b - a)) {
		out = `${out.slice(0, dollarOffset)}\\${out.slice(dollarOffset)}`;
	}
	return out;
}

export function prepareMarkdownForDeserialize(source: string): string {
	// Normalize math delimiters first: `\[…\]` / `\(…\)` become dollar math and
	// a standalone single-line `$$…$$` becomes a display fence, so the passes
	// below protect the rewritten math and the remark-math sniff in
	// `selectMarkdownRemarkPluginsForDeserialize` sees the canonical `$` shape.
	const normalized = normalizeNoteMarkdownMath(source);
	// Cheap applicability guards so a document that cannot contain the pattern
	// skips the full line scan entirely (the common plain-note case).
	let out = normalized;
	if (COLLAPSIBLE_BLANK_SEQUENCE.test(out)) {
		out = preserveExtraBlankLines(out);
	}
	if (out.includes("$$")) {
		out = escapeUnclosedBlockMath(out);
	}
	// After the block-math pass so an already-repaired `\$` fence cannot
	// desync the math tracking below. Undo entities that a previous save
	// wrote inside math before the brace / `<` passes see the source.
	if (out.includes("&")) {
		out = unescapeMathRegions(out);
	}
	out = escapeStrayLessThan(out);
	return escapeStrayMdxBraces(out);
}

/** Two blank-ish lines in a row: the only shape `preserveExtraBlankLines` rewrites. */
const COLLAPSIBLE_BLANK_SEQUENCE = /\n[ \t\r]*\n/;

/** `{` / `}` outside code and math, i.e. MDX expression-looking text. */
const MDX_BRACE = /[{}]/;

/**
 * Escape `{` / `}` that `remarkMdx` would parse as a JS expression.
 *
 * LaTeX conventions in prose (`\(...\{x\}...\)`, `\max\{a,b\}`) make acorn
 * throw on the first `{`. Plate then falls back to `splitIncompleteMdx`, which
 * mistakes inline math such as `$\rho<1$` for an unclosed JSX tag and drops
 * every following block — silent truncation of most of the note. Entities keep
 * the braces literal (remark decodes them back) while MDX never sees them.
 *
 * The backslash of a LaTeX `\{` / `\}` is dropped: otherwise markdown escapes
 * the `&` and the entity would show up verbatim. Code fences, `$$` math,
 * inline code and inline math are left untouched.
 */
export function escapeStrayMdxBraces(source: string): string {
	if (!MDX_BRACE.test(source)) return source;
	const mask = buildLiteralMask(source);
	// Quoted table attributes are directive syntax rather than prose MDX.
	for (const match of source.matchAll(
		/^ {0,3}::research-table\{[^}\r\n]*\}[ \t]*\r?$/gm,
	)) {
		mask.fill(1, match.index, match.index + match[0].length);
	}
	let out = "";
	let last = 0;
	for (let i = 0; i < source.length; i += 1) {
		const char = source[i];
		if ((char !== "{" && char !== "}") || mask[i]) continue;
		const start = isEscaped(source, i) ? i - 1 : i;
		out += source.slice(last, start);
		out += char === "{" ? "&#123;" : "&#125;";
		last = i + 1;
	}
	return last === 0 ? source : out + source.slice(last);
}

/** Characters allowed to start a JSX name (`remarkMdx` tag). */
const JSX_NAME_START = /[\p{ID_Start}$_]/u;
/** Continuation of a JSX / HTML tag name. */
const TAG_NAME_CONTINUE = /[\p{ID_Continue}$_\-.:]/u;
/** A `<` before whitespace is plain text, not a tag. */
const MARKDOWN_SPACE = /[ \t\n\v\f\r]/;

/**
 * Tags the editor actually keeps. Anything else is prose (`<Constraints>`,
 * `<id>`, `<AI Paper Analyst>`) and must not reach `remarkMdx`.
 *
 * `div` / `center` / `iframe` / `<p align>` are raw HTML blocks. `p` without
 * `align` unwraps to a paragraph. `br` is a hard break. The inline names are
 * Plate marks. `callout` is the MDX form of an attribute-bearing callout.
 */
const SUPPORTED_TAGS = new Set([
	"div",
	"center",
	"iframe",
	"p",
	"br",
	"u",
	"sub",
	"sup",
	"mark",
	"kbd",
	"callout",
]);

/** Opening these (when `p` has `align`) preserves the inner source slice. */
const RAW_BLOCK_TAGS = new Set(["div", "center", "iframe"]);

/**
 * Void elements Plate's `htmlToJsx` rewrites in place. Inside a raw HTML
 * block they are part of the preserved slice, so an unclosed `<img>` must
 * not be escaped into `&lt;img>`.
 */
const VOID_TAGS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

type TagHit = {
	name: string;
	kind: "open" | "close";
	/** Void or `/>`. No matching close is required. */
	selfClosing: boolean;
	/** Balanced open keeps its inner markup verbatim. */
	raw: boolean;
	/** Index of `<`. */
	pos: number;
	/** Index just after the closing `>`. */
	end: number;
};

type RawRange = {
	name: string;
	start: number;
	end: number;
	contentStart: number;
	contentEnd: number;
};

/**
 * Rewrite `<` that `remarkMdx` would treat as JSX, except supported tags.
 *
 * Plate only enters `splitIncompleteMdx` after the MDX parse throws. That
 * recovery cuts at the first `<name` in the raw string — including inside
 * code — and then keeps a single inline block of the tail. Escaping to
 * `&lt;` avoids the throw: the tokenizer cannot see a tag, and remark
 * decodes the entity back to a visible `<`.
 *
 * Skips code fences, block math, inline code, and inline math. Balanced
 * raw HTML (`<div>…</div>` and the other preserved blocks) is left intact,
 * including nested tags such as `<img>` / `<b>`, because that slice is
 * saved verbatim. An unclosed tag inside that slice is still escaped; it
 * would throw and take the rest of the note with it.
 *
 * CommonMark angle-bracket destinations (`![alt](<path>)`) are skipped too:
 * their `<` opens a destination rather than a tag, and remark resolves the
 * url from it.
 */
export function escapeStrayLessThan(source: string): string {
	if (!source.includes("<")) return source;
	const mask = buildLiteralMask(source);
	markAngleDestinations(source, mask);
	const { ranges: rawRanges, unclosed } = findBalancedRawRanges(source, mask);
	const escapeAt = new Set<number>(unclosed);
	collectProseEscapes(source, mask, rawRanges, escapeAt);
	for (const range of rawRanges) {
		collectUnclosedInsideRaw(source, mask, rawRanges, range, escapeAt);
	}
	return applyEscapes(source, escapeAt);
}

/**
 * CommonMark 尖括号 destination（`![alt](<path>)`）里的 `<` 是 destination 的
 * 开始，不是 JSX 标签。标成字面量后 `escapeStrayLessThan` 不会碰它，remark 按
 * CommonMark 解析出正确的 url，源文本也不被改写。
 */
function markAngleDestinations(source: string, mask: Uint8Array): void {
	for (const { start, end } of findAngleDestinations(
		source,
		(index) => mask[index] === 1,
	)) {
		mask.fill(1, start, end + 1);
	}
}

/**
 * 把尖括号 destination 从 Plate 的 `htmlToJsx` 改写里保护出来。
 *
 * MDX 打开时 Plate 会对整篇文档跑一遍 `htmlToJsx`，它把 `<source/x.png>` 当成
 * void 标签补成 `<source/x.png />`，把图片 url 改坏。destination 的首个字符
 * 实体化之后 `htmlToJsx` 看不到标签名，remark 解码实体后 url 不变。
 */
export function protectAngleDestinationFromHtmlJsx(source: string): string {
	const mask = buildLiteralMask(source);
	return protectAngleDestinations(source, (index) => mask[index] === 1);
}

/**
 * 标出 source 里已经是字面量的区间：代码块、行内代码、公式。
 *
 * 这些位置的 `<`、`{`、`}` 不是 JSX/MDX 语法，转义与改写都要跳过。
 * 公式按 micromark 的 math 规则扫整篇：`$` / `$$` 可以跨行，列表项里
 * 缩进超过 3 格的 `$$` 围栏仍然是公式，根上 4 格缩进则仍是缩进代码块。
 */
export function buildLiteralMask(source: string): Uint8Array {
	return literalRegions(source).all;
}

function findBalancedRawRanges(
	source: string,
	mask: Uint8Array,
): { ranges: RawRange[]; unclosed: number[] } {
	const ranges: RawRange[] = [];
	const stack: RawRange[] = [];
	for (let i = 0; i < source.length; i += 1) {
		const tag = readTagAt(source, i, mask);
		if (!tag) continue;
		i = tag.end - 1;
		if (tag.kind === "open") {
			if (tag.raw && !tag.selfClosing) {
				stack.push({
					name: tag.name,
					start: tag.pos,
					end: tag.end,
					contentStart: tag.end,
					contentEnd: tag.end,
				});
			}
			continue;
		}
		const idx = findLastName(stack, tag.name);
		if (idx < 0) continue;
		const frame = stack[idx];
		if (!frame) continue;
		frame.end = tag.end;
		frame.contentEnd = tag.pos;
		ranges.push(frame);
		stack.splice(idx);
	}
	return { ranges, unclosed: stack.map((frame) => frame.start) };
}

function collectProseEscapes(
	source: string,
	mask: Uint8Array,
	rawRanges: RawRange[],
	escapeAt: Set<number>,
): void {
	const stack: { name: string; pos: number }[] = [];
	for (let i = 0; i < source.length; i += 1) {
		if (source[i] !== "<" || mask[i] || isEscaped(source, i)) continue;
		if (insideRaw(i, rawRanges)) continue;
		if (source.startsWith("<!--", i)) {
			const end = source.indexOf("-->", i + 4);
			if (end < 0) escapeAt.add(i);
			else i = end + 2;
			continue;
		}
		const tag = readTagAt(source, i, mask);
		if (!tag) {
			if (!isTextualLessThan(source, i)) escapeAt.add(i);
			continue;
		}
		i = tag.end - 1;
		if (!SUPPORTED_TAGS.has(tag.name)) {
			escapeAt.add(tag.pos);
			continue;
		}
		if (tag.kind === "close") {
			const idx = findLastName(stack, tag.name);
			if (idx < 0) escapeAt.add(tag.pos);
			else stack.splice(idx, 1);
			continue;
		}
		if (!tag.selfClosing && !tag.raw)
			stack.push({ name: tag.name, pos: tag.pos });
	}
	for (const frame of stack) escapeAt.add(frame.pos);
}

/** Unclosed tags inside a preserved HTML slice still crash MDX. */
function collectUnclosedInsideRaw(
	source: string,
	mask: Uint8Array,
	rawRanges: RawRange[],
	range: RawRange,
	escapeAt: Set<number>,
): void {
	const stack: { name: string; pos: number }[] = [];
	for (let i = range.contentStart; i < range.contentEnd; i += 1) {
		if (source[i] !== "<" || mask[i] || isEscaped(source, i)) continue;
		if (insideNestedRaw(i, range, rawRanges)) continue;
		if (source.startsWith("<!--", i)) {
			const end = source.indexOf("-->", i + 4);
			if (end < 0 || end + 3 > range.contentEnd) escapeAt.add(i);
			else i = end + 2;
			continue;
		}
		const tag = readTagAt(source, i, mask);
		if (!tag || tag.end > range.contentEnd) {
			if (!isTextualLessThan(source, i)) escapeAt.add(i);
			continue;
		}
		i = tag.end - 1;
		if (tag.kind === "close") {
			const idx = findLastName(stack, tag.name);
			if (idx < 0) escapeAt.add(tag.pos);
			else stack.splice(idx, 1);
			continue;
		}
		if (!tag.selfClosing) stack.push({ name: tag.name, pos: tag.pos });
	}
	for (const frame of stack) escapeAt.add(frame.pos);
}

function insideRaw(index: number, ranges: RawRange[]): boolean {
	return ranges.some((range) => index >= range.start && index < range.end);
}

function insideNestedRaw(
	index: number,
	parent: RawRange,
	ranges: RawRange[],
): boolean {
	return ranges.some(
		(range) =>
			range !== parent &&
			range.start > parent.start &&
			index >= range.start &&
			index < range.end,
	);
}

function readTagAt(
	source: string,
	i: number,
	mask: Uint8Array,
): (TagHit & { name: string }) | null {
	if (source[i] !== "<" || mask[i] || isEscaped(source, i)) return null;
	let j = i + 1;
	if (j >= source.length || mask[j]) return null;
	let kind: TagHit["kind"] = "open";
	if (source[j] === "/") {
		kind = "close";
		j += 1;
	}
	if (j >= source.length || source[j] === ">" || mask[j]) return null;
	const first = source[j];
	if (first === undefined || !JSX_NAME_START.test(first)) return null;
	j += 1;
	while (
		j < source.length &&
		!mask[j] &&
		TAG_NAME_CONTINUE.test(source[j] ?? "")
	) {
		j += 1;
	}
	const name = source.slice(i + (kind === "close" ? 2 : 1), j).toLowerCase();
	const attrStart = j;
	let quote: '"' | "'" | null = null;
	for (; j < source.length; j += 1) {
		if (mask[j]) return null;
		const ch = source[j];
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === ">") {
			const selfClosing = source[j - 1] === "/";
			const attrs = source.slice(attrStart, selfClosing ? j - 1 : j);
			return {
				name,
				kind,
				selfClosing: selfClosing || VOID_TAGS.has(name),
				raw: kind === "open" && isRawBlock(name, attrs),
				pos: i,
				end: j + 1,
			};
		}
	}
	return null;
}

function isRawBlock(name: string, attrs: string): boolean {
	if (RAW_BLOCK_TAGS.has(name)) return true;
	return name === "p" && /\balign\s*=/i.test(attrs);
}

/** `<` followed by whitespace is already legal MDX text (`a < b`). */
function isTextualLessThan(source: string, i: number): boolean {
	const next = source[i + 1];
	return next !== undefined && MARKDOWN_SPACE.test(next);
}

function applyEscapes(source: string, escapeAt: Set<number>): string {
	if (escapeAt.size === 0) return source;
	const positions = [...escapeAt].sort((a, b) => a - b);
	let out = "";
	let last = 0;
	for (const pos of positions) {
		out += source.slice(last, pos);
		out += "&lt;";
		last = pos + 1;
	}
	return out + source.slice(last);
}

function findLastName(
	stack: readonly { name: string }[],
	name: string,
): number {
	for (let i = stack.length - 1; i >= 0; i -= 1) {
		if (stack[i]?.name === name) return i;
	}
	return -1;
}

/** True when the character at `i` is preceded by an odd number of `\`. */
function isEscaped(text: string, i: number): boolean {
	let backslashes = 0;
	for (let j = i - 1; j >= 0 && text[j] === "\\"; j -= 1) backslashes += 1;
	return backslashes % 2 === 1;
}
