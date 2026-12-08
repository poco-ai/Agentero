/**
 * Normalize common LaTeX shapes in agent/markdown text so Streamdown + KaTeX
 * (remark-math) can render them.
 *
 * remark-math only sees `$…$` / `$$…$$` (and we enable single-dollar). Models
 * often emit:
 * - bare TeX: `\pi_\theta`
 * - TeX delimiters: `\(...\)` / `\[...\]`
 * - block environments: `\begin{equation}...\end{equation}`
 * without dollar wrapping. Bare `_` also breaks GFM emphasis, so wrapping helps
 * both rendering and layout. KaTeX cannot render `equation` / `multline` /
 * `flalign` wrappers, so those are stripped while the inner math is kept.
 *
 * Blogs (MathJax) additionally rely on page-global macros:
 * - `\newcommand{name}{body}` without the leading backslash KaTeX requires;
 * - a macro defined once (inside the first equation that uses it) and reused
 *   by later equations — KaTeX renders each equation in isolation;
 * - names that collide with KaTeX builtins (`\argmin`, `\argmax`), where
 *   `\newcommand` errors outright;
 * - definitions inside `align` that do not survive `&`/`\\` cell boundaries;
 * - `\label` / `\eqref` cross-references, which KaTeX only supports inside
 *   numbered environments.
 * Definitions are therefore collected document-wide, skipping fenced and inline
 * code, and textually expanded at use sites outside that code. Statements are
 * dropped, labels are numbered in display order and `\eqref`/`\ref` resolve to
 * those numbers. MathJax-only `\require` and
 * `\cancel` are stripped (degrading to the argument), and older cached markdown
 * whose `$$…$$` blocks were escaped by the HTML→Markdown step is unescaped.
 */

/** Fenced code, inline code, or existing dollar math — leave untouched. */
const PROTECTED =
	/```[\s\S]*?```|`[^`\n]*`|\$\$[\s\S]*?\$\$|\$(?:\\\$|[^$\n])+\$/g;

/** `\(…\)` inline and `\[…\]` display (non-greedy, allows nested `\cmd`). */
const TEX_DISPLAY = /\\\[([\s\S]*?)\\\]/g;
const TEX_INLINE = /\\\(([\s\S]*?)\\\)/g;

/** `\begin{env}...\end{env}` block environments (blogs, RSS excerpts). */
const TEX_ENV =
	/\\begin\{(equation\*?|multline\*?|flalign\*?|align\*?|alignat\*?|gather\*?|aligned|eqnarray\*?)\}([\s\S]*?)\\end\{\1\}/g;

/** Environments whose wrappers KaTeX cannot render (inner math is kept). */
const ENV_STRIP_WRAPPERS = /^(equation|multline|flalign)/;

/**
 * Bare command with at least one subscript/superscript, e.g. `\pi_\theta`,
 * `\alpha^{2}`, `x_\mathrm{t}`-style `\\mathrm{t}` scripts.
 */
const BARE_SCRIPTED =
	/(?<![$\\])\\[a-zA-Z]+(?:\{[^{}]*\})*(?:[_^](?:\{[^{}]*\}|\\[a-zA-Z]+(?:\{[^{}]*\})*|[A-Za-z0-9]+))+/g;

/**
 * Bare command with brace args only, e.g. `\frac{a}{b}`, `\mathcal{L}`.
 * Requires at least one `{…}` to avoid wrapping plain `\pi` or `\n`.
 */
const BARE_BRACED = /(?<![$\\])\\[a-zA-Z]+(?:\{[^{}]*\})+/g;

/** Dollar math regions after all transforms: display `$$…$$` or inline `$…$`. */
const MATH_REGION = /\$\$[\s\S]*?\$\$|\$[^$\n]+\$/g;
/**
 * Math regions for entity repair in agent messages. Openers preceded by a
 * backslash are escaped dollars, not math. Inline `$…$` may cross single
 * newlines inside one paragraph, but not a blank line.
 */
const REPAIR_MATH_REGION =
	/(?<!\\)\$\$[\s\S]*?\$\$|(?<!\\)\$(?:\\\$|[^$\n]|\n(?![ \t\r]*\n))+?\$/g;

function transformMathRegion(text: string): string {
	if (!text.includes("\\")) return text;

	// Converted regions are stashed behind placeholders so later passes
	// (bare-command wrapping) cannot fragment their insides.
	const stash: string[] = [];
	const keep = (value: string) => {
		stash.push(value);
		return `${stash.length - 1}`;
	};

	let out = text.replace(TEX_ENV, (match, env: string, body: string) =>
		keep(ENV_STRIP_WRAPPERS.test(env) ? `$$${body.trim()}$$` : `$$${match}$$`),
	);
	out = out
		.replace(TEX_DISPLAY, (_m, body: string) => keep(`$$${body}$$`))
		.replace(TEX_INLINE, (_m, body: string) => keep(`$${body}$`));

	out = out.replace(BARE_SCRIPTED, (match) => keep(`$${match}$`));
	out = out.replace(BARE_BRACED, (match) => keep(`$${match}$`));

	return out.replace(/(\d+)/g, (_m, i: string) => stash[Number(i)]);
}

/** Balanced `{…}` group starting at `s[i]`; returns [inner, indexAfter]. */
function readBraced(s: string, i: number): [string, number] | null {
	if (s[i] !== "{") return null;
	let depth = 0;
	for (let j = i; j < s.length; j++) {
		if (s[j] === "\\") {
			j++;
			continue;
		}
		if (s[j] === "{") depth++;
		else if (s[j] === "}" && --depth === 0) return [s.slice(i + 1, j), j + 1];
	}
	return null;
}

/**
 * Collect `\newcommand` / `\renewcommand` definitions document-wide and drop
 * the statements: uses are expanded textually later, which sidesteps KaTeX's
 * per-equation macro scope, builtin-name collisions and align cell groups.
 * Parameterized bodies (`#1`) cannot be expanded; those statements stay,
 * rewritten to KaTeX's `\newcommand{\name}` form.
 */
function collectNewcommands(source: string): {
	text: string;
	defs: Map<string, string>;
} {
	const defs = new Map<string, string>();
	let out = "";
	let last = 0;
	for (const m of source.matchAll(/\\(re)?newcommand(?![a-zA-Z])/g)) {
		const start = m.index ?? 0;
		let i = start + m[0].length;
		while (/\s/.test(source[i] ?? "")) i++;
		const nameGroup = readBraced(source, i);
		if (!nameGroup) continue;
		const [rawName, afterName] = nameGroup;
		let j = afterName;
		let optional = "";
		if (source[j] === "[") {
			const close = source.indexOf("]", j);
			if (close === -1) continue;
			optional = source.slice(j, close + 1);
			j = close + 1;
		}
		while (/\s/.test(source[j] ?? "")) j++;
		const bodyGroup = readBraced(source, j);
		if (!bodyGroup) continue;
		let [body, afterBody] = bodyGroup;
		const name = rawName.replace(/^\\+/, "");
		if (!/^[a-zA-Z]+$/.test(name)) continue;
		if (body.includes("#")) {
			out +=
				source.slice(last, start) +
				`\\${m[1] ? "re" : ""}newcommand{\\${name}}${optional}{${body}}`;
			last = afterBody;
			continue;
		}
		for (const [prevName, prevBody] of defs) {
			body = body.replace(
				new RegExp(`\\\\${prevName}(?![a-zA-Z])`, "g"),
				() => prevBody,
			);
		}
		if (!defs.has(name)) defs.set(name, body);
		out += source.slice(last, start);
		last = afterBody;
	}
	return { text: out + source.slice(last), defs };
}

/**
 * Turn the entities the note loader writes (`&#123;`, `&#125;`, `&lt;`) back
 * into the characters KaTeX needs. remark-math keeps math as raw text, so an
 * entity saved inside `$` / `$$` never becomes `{` on its own. `&gt;` and
 * `&amp;` are left alone: that pass never emits them, and decoding them makes
 * `\&amp;lt;` drift across loads.
 */
export function unescapeMathEntities(text: string): string {
	if (!text.includes("&")) return text;
	return text.replace(/&#123;|&#125;|&lt;/g, (entity) => {
		switch (entity) {
			case "&#123;":
				return "{";
			case "&#125;":
				return "}";
			case "&lt;":
				return "<";
			default:
				return entity;
		}
	});
}

/**
 * Older pipelines let bare `$$…$$` blocks run through the HTML→Markdown
 * converter, which markdown-escapes them (`\cmd` → `\\cmd`, `[` → `\[`).
 * Doubled backslashes before a letter mark such regions; unescape them.
 * Entities are decoded only in math that is not inside code.
 */
function repairEscapedMath(source: string): string {
	const literal = noteLiteralRanges(source);
	let literalIndex = 0;
	return source.replace(REPAIR_MATH_REGION, (region, offset: number) => {
		const end = offset + region.length;
		while (
			literalIndex < literal.length &&
			(literal[literalIndex]?.end ?? 0) <= offset
		) {
			literalIndex += 1;
		}
		const range = literal[literalIndex];
		if (range && end > range.start && offset < range.end) return region;
		let out = region;
		if (region.startsWith("$$") && /\\\\[a-zA-Z]/.test(region)) {
			out = out.replace(/\\\\/g, "\\").replace(/\\([[\]_{}#&*+!.|-])/g, "$1");
		}
		return unescapeMathEntities(out);
	});
}

/** MathJax's `\cancel{X}` (and b/xcancel) has no KaTeX core equivalent. */
function dropCancel(s: string): string {
	let out = "";
	let last = 0;
	for (const m of s.matchAll(/\\(b|x)?cancel(?![a-zA-Z])/g)) {
		const start = m.index ?? 0;
		let i = start + m[0].length;
		while (/\s/.test(s[i] ?? "")) i++;
		const group = readBraced(s, i);
		if (!group) continue;
		out += s.slice(last, start) + group[0];
		last = group[1];
	}
	return out + s.slice(last);
}

/** Map each `\label` key to its 1-based display-equation number. */
function numberLabels(result: string): Map<string, number> {
	const labels = new Map<string, number>();
	let n = 0;
	for (const m of result.matchAll(MATH_REGION)) {
		if (!m[0].startsWith("$$")) continue;
		n++;
		for (const lm of m[0].matchAll(/\\label\{([^{}]*)\}/g))
			labels.set(lm[1], n);
	}
	return labels;
}

/**
 * Render a display-math region that occupies a whole line as a multi-line
 * `$$` fence. Fences on their own lines yield flow math (display mode, needed
 * for `\tag` / align); a single-line `$$…$$` parses as inline math, which is
 * the only shape that survives mid-sentence (e.g. inside a blockquote line).
 * Returns null when the region shares its line with other content.
 */
function fenceDisplayMath(
	whole: string,
	offset: number,
	regionLength: number,
	inner: string,
): string | null {
	const lineStart = whole.lastIndexOf("\n", offset - 1) + 1;
	const lineEndIdx = whole.indexOf("\n", offset + regionLength);
	const lineEnd = lineEndIdx === -1 ? whole.length : lineEndIdx;
	const before = whole.slice(lineStart, offset);
	const after = whole.slice(offset + regionLength, lineEnd);
	const prefix = /^(\s*(?:>\s?)+|\s*)/.exec(before)?.[1] ?? "";
	if (before !== prefix || after.trim() !== "") return null;
	const stripped = inner
		.split("\n")
		.map((line) => line.replace(/^(\s*(?:>\s?)+)+\s*/, ""))
		.join("\n")
		.trim();
	// `before` already carries the prefix on the opening fence line.
	const body = stripped
		.split("\n")
		.map((line) => prefix + line)
		.join("\n");
	return `$$\n${body}\n${prefix}$$`;
}

/**
 * Strip `\label`, resolve `\eqref`/`\ref` to display numbers, and inject
 * document-level macro definitions into regions that use them without a
 * local `\newcommand`.
 */
function rewriteMathRegions(
	result: string,
	defs: Map<string, string>,
	labels: Map<string, number>,
): string {
	return result.replace(
		MATH_REGION,
		(region, offset: number, whole: string) => {
			const display = region.startsWith("$$");
			const delim = display ? "$$" : "$";
			let inner = region.slice(delim.length, region.length - delim.length);
			inner = inner.replace(/\\label\{[^{}]*\}/g, "");
			inner = inner.replace(
				/\\(?:eqref|ref)(?![a-zA-Z])\s*\{([^{}]*)\}/g,
				(_m, key: string) => {
					const n = labels.get(key.trim());
					return n ? `(${n})` : "(?)";
				},
			);
			inner = dropCancel(inner.replace(/\\require\s*\{[^{}]*\}/g, ""));
			for (const [name, body] of defs) {
				inner = inner.replace(
					new RegExp(`\\\\${name}(?![a-zA-Z])`, "g"),
					() => body,
				);
			}
			if (!display) return `${delim}${inner}${delim}`;
			return (
				fenceDisplayMath(whole, offset, region.length, inner) ??
				`$$${inner.trim()}$$`
			);
		},
	);
}

/**
 * Fenced and inline code, stashed with the same spans `PROTECTED` treats as
 * code. Dollar math stays in place. Private-use sentinels cannot collide with
 * TeX or with the note-delimiter markers.
 */
function maskCodeRegions(source: string): { text: string; code: string[] } {
	if (!source.includes("`")) return { text: source, code: [] };
	const code: string[] = [];
	const text = source.replace(PROTECTED, (region) => {
		if (!region.startsWith("`")) return region;
		code.push(region);
		return `\uE002${code.length - 1}\uE003`;
	});
	return { text, code };
}

function unmaskCodeRegions(source: string, code: string[]): string {
	if (code.length === 0) return source;
	return source.replace(
		/\uE002(\d+)\uE003/g,
		(region, index: string) => code[Number(index)] ?? region,
	);
}

/** Prepare markdown so KaTeX can render common agent LaTeX forms. */
export function normalizeMarkdownMath(source: string): string {
	if (!source?.includes("\\")) {
		// Entity repair does not need a backslash (`$$a^{&#123;b&#125;}$$`).
		return source?.includes("&") ? repairEscapedMath(source) : source;
	}

	// Older cached markdown may still carry KaTeX-unsupported env
	// wrappers inside $$…$$; $$ regions are protected below, so unwrap first.
	const unwrapped = source.replace(
		/\$\$\s*\\begin\{(equation\*?|multline\*?|flalign\*?)\}([\s\S]*?)\\end\{\1\}\s*\$\$/g,
		(_m, _env: string, body: string) => `$$${body.trim()}$$`,
	);

	// Collect macros only from prose and math. A literal `\newcommand` in
	// code must stay text, and must not expand math elsewhere. The stash
	// is restored after region rewrites so those expansions stay out of code.
	const { text: visible, code } = maskCodeRegions(repairEscapedMath(unwrapped));
	const { text: fixed, defs } = collectNewcommands(visible);

	let result = "";
	let last = 0;
	for (const match of fixed.matchAll(PROTECTED)) {
		const start = match.index ?? 0;
		if (start > last) {
			result += transformMathRegion(fixed.slice(last, start));
		}
		result += match[0];
		last = start + match[0].length;
	}
	if (last < fixed.length) {
		result += transformMathRegion(fixed.slice(last));
	}

	return unmaskCodeRegions(
		rewriteMathRegions(result, defs, numberLabels(result)),
		code,
	);
}

/**
 * A complete wiki link / embed. Its alias escapes `[` and `]` as `\[` / `\]`,
 * which is also the TeX display delimiter, so the token must stay literal.
 */
const NOTE_WIKI_LINK = /!?\[\[(?:\\.|[^\]\\\n])+\]\]/g;

/** Existing dollar math plus TeX-delimited math in a note body. */
const NOTE_MATH =
	/(?<!\\)\$\$([\s\S]*?)\$\$|(?<!\\)\$(?:\\\$|[^$\n])+\$|(?<!\\)\\\[([\s\S]*?)\\\]|(?<!\\)\\\(([\s\S]*?)\\\)/g;

type NoteRange = { start: number; end: number };

type NotePrefix = {
	/** Offset in the line after blockquote markers and the spaces that follow. */
	offset: number;
	depth: number;
};

/** Blockquote markers (`>` with up to three leading spaces each) at line start. */
function readNoteQuotePrefix(line: string): NotePrefix {
	let offset = 0;
	let depth = 0;
	while (true) {
		let index = offset;
		let spaces = 0;
		while (spaces < 3 && line[index] === " ") {
			spaces += 1;
			index += 1;
		}
		if (line[index] !== ">") break;
		index += 1;
		if (line[index] === " " || line[index] === "\t") index += 1;
		offset = index;
		depth += 1;
	}
	return { offset, depth };
}

type NoteList = { contentColumn: number; quoteDepth: number };

const NOTE_LIST_MARKER = /^([-+*]|\d{1,9}[.)])(?:( {1,4})(?=[^ \t])|[ \t]*$)/;

function readNoteListMarker(rest: string): { contentWidth: number } | null {
	const match = NOTE_LIST_MARKER.exec(rest);
	if (!match?.[1]) return null;
	const padding = match[2]?.length ?? 1;
	return { contentWidth: match[1].length + padding };
}

/** Content column of the innermost list, relative to the blockquote prefix. */
function noteContainerIndent(lists: readonly NoteList[]): number {
	return lists[lists.length - 1]?.contentColumn ?? 0;
}

function popNoteLists(
	lists: readonly NoteList[],
	prefix: NotePrefix,
	rest: string,
): NoteList[] {
	if (rest.trim() === "") return [...lists];
	const indent = leadingNoteSpaces(rest);
	const next = [...lists];
	while (next.length > 0) {
		const top = next[next.length - 1];
		if (!top) break;
		if (prefix.depth >= top.quoteDepth && indent >= top.contentColumn) break;
		next.pop();
	}
	return next;
}

/** ATX heading or thematic break, after the blockquote prefix. */
const NOTE_BLOCK_LINE =
	/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$)/;

function leadingNoteSpaces(text: string): number {
	let count = 0;
	while (text[count] === " ") count += 1;
	return count;
}

type NoteFence = {
	character: string;
	length: number;
	quoteDepth: number;
	lists: NoteList[];
};

/**
 * Code fence in `rest` (after the blockquote prefix). Inside a list the fence
 * may follow the item's content indent, plus up to three spaces. A closing
 * fence has nothing but spaces after it.
 */
function readNoteCodeFence(
	rest: string,
	lists: readonly NoteList[],
	closing: boolean,
): { character: string; length: number } | null {
	const content = noteContainerIndent(lists);
	const indent = leadingNoteSpaces(rest);
	if (indent < content || indent - content > 3) return null;
	const after = rest.slice(indent);
	const marker = /^(`{3,}|~{3,})/.exec(after)?.[1];
	if (!marker?.[0]) return null;
	if (closing && after.slice(marker.length).trim() !== "") return null;
	return { character: marker[0], length: marker.length };
}

/**
 * Offsets of literal regions: fenced code (``` / `~~~`, quote- and
 * list-prefixed, closed or running to the container end), indented code
 * blocks, inline code spans (which may cross single newlines), and complete
 * wiki links. Delimiter rewrites must never touch these; rewrite matches are
 * dropped when they overlap a range.
 *
 * The closing fence may be longer than the opening run (valid CommonMark).
 */
function noteLiteralRanges(source: string): NoteRange[] {
	const ranges: NoteRange[] = [];
	const lines = source.split("\n");
	let offset = 0;
	let fence: NoteFence | null = null;
	let indented: { quoteDepth: number; lists: NoteList[] } | null = null;
	let lists: NoteList[] = [];
	// Indented code cannot interrupt a paragraph, but may follow a blank line
	// or another block (heading, thematic break, closed fence).
	let prevAllowsIndentedCode = true;
	for (const line of lines) {
		const lineStart = offset;
		const lineEnd = offset + line.length;
		offset = lineEnd + 1;
		const logical = line.endsWith("\r") ? line.slice(0, -1) : line;
		const prefix = readNoteQuotePrefix(logical);
		const rest = logical.slice(prefix.offset);
		const blank = logical.trim() === "";

		if (fence) {
			const close = readNoteCodeFence(rest, fence.lists, true);
			const inContainer =
				prefix.depth >= fence.quoteDepth &&
				(fence.lists.length === 0 ||
					blank ||
					leadingNoteSpaces(rest) >= noteContainerIndent(fence.lists));
			if (
				close &&
				inContainer &&
				prefix.depth === fence.quoteDepth &&
				close.character === fence.character &&
				close.length >= fence.length
			) {
				fence = null;
				ranges.push({ start: lineStart, end: lineEnd });
				prevAllowsIndentedCode = true;
				continue;
			}
			if (blank || inContainer) {
				ranges.push({ start: lineStart, end: lineEnd });
				prevAllowsIndentedCode = true;
				continue;
			}
			fence = null;
		}

		if (indented) {
			if (blank) {
				ranges.push({ start: lineStart, end: lineEnd });
				continue;
			}
			const inContainer =
				prefix.depth >= indented.quoteDepth &&
				(indented.lists.length === 0 ||
					leadingNoteSpaces(rest) >= noteContainerIndent(indented.lists));
			if (
				inContainer &&
				leadingNoteSpaces(rest) >= noteContainerIndent(indented.lists) + 4
			) {
				ranges.push({ start: lineStart, end: lineEnd });
				prevAllowsIndentedCode = false;
				continue;
			}
			indented = null;
		}

		if (blank) {
			prevAllowsIndentedCode = true;
			continue;
		}

		lists = popNoteLists(lists, prefix, rest);
		let contentRest = rest;
		let markerOnLine = false;
		const marker = readNoteListMarker(rest.slice(leadingNoteSpaces(rest)));
		if (marker) {
			const indent = leadingNoteSpaces(rest);
			const parent = noteContainerIndent(lists);
			if (indent - parent >= 0 && indent - parent <= 3) {
				lists = [
					...lists,
					{
						contentColumn: indent + marker.contentWidth,
						quoteDepth: prefix.depth,
					},
				];
				markerOnLine = true;
				contentRest = rest;
			}
		}

		const open =
			readNoteCodeFence(contentRest, lists, false) ??
			(markerOnLine
				? readNoteCodeFence(
						contentRest.slice(noteContainerIndent(lists)),
						[],
						false,
					)
				: null);
		if (open) {
			fence = {
				...open,
				quoteDepth: prefix.depth,
				lists: lists.map((item) => ({ ...item })),
			};
			ranges.push({ start: lineStart, end: lineEnd });
			prevAllowsIndentedCode = false;
			continue;
		}

		if (
			prevAllowsIndentedCode &&
			leadingNoteSpaces(rest) >= noteContainerIndent(lists) + 4
		) {
			indented = {
				quoteDepth: prefix.depth,
				lists: lists.map((item) => ({ ...item })),
			};
			ranges.push({ start: lineStart, end: lineEnd });
			prevAllowsIndentedCode = false;
			continue;
		}
		prevAllowsIndentedCode = NOTE_BLOCK_LINE.test(rest);
	}

	// Inline code spans and wiki links, skipping anything already literal.
	const sorted = ranges.sort((a, b) => a.start - b.start);
	const spans: NoteRange[] = [];
	let rangeIndex = 0;
	let index = 0;
	while (index < source.length) {
		while (
			rangeIndex < sorted.length &&
			(sorted[rangeIndex]?.end ?? 0) <= index
		) {
			rangeIndex += 1;
		}
		const current = sorted[rangeIndex];
		if (current && index >= current.start && index < current.end) {
			index = current.end;
			continue;
		}
		if (source[index] === "`" && !isNoteEscaped(source, index)) {
			const end = findNoteInlineCodeEnd(source, index);
			if (end !== -1) {
				spans.push({ start: index, end });
				index = end;
				continue;
			}
		}
		index += 1;
	}
	for (const match of source.matchAll(NOTE_WIKI_LINK)) {
		const start = match.index ?? 0;
		spans.push({ start, end: start + match[0].length });
	}
	return [...sorted, ...spans].sort((a, b) => a.start - b.start);
}

function isNoteEscaped(text: string, index: number): boolean {
	let backslashes = 0;
	for (let j = index - 1; j >= 0 && text[j] === "\\"; j -= 1) backslashes += 1;
	return backslashes % 2 === 1;
}

/** Closing offset of an inline code span, allowing single newlines, or -1. */
function findNoteInlineCodeEnd(source: string, index: number): number {
	let openLength = 0;
	while (source[index + openLength] === "`") openLength += 1;
	let cursor = index + openLength;
	while (cursor < source.length) {
		if (source[cursor] === "\n") {
			const next = source.indexOf("\n", cursor + 1);
			const nextLine = source.slice(
				cursor + 1,
				next === -1 ? source.length : next,
			);
			if (nextLine.trim() === "") return -1;
			cursor += 1;
			continue;
		}
		if (source[cursor] === "`") {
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

/** Delimiter a note formula was written with; kept so a save can restore it. */
export type TexDelimiter = "bracket" | "paren";

/**
 * Invisible per-formula markers carrying `\[…\]` / `\(…\)` through the parse.
 *
 * `remark-math` only understands `$` / `$$`, so this normalization rewrites
 * the TeX delimiters before deserialize. Without a marker the original
 * delimiter would be lost and the next save would rewrite the file to dollar
 * math (#1171); the marker is moved onto the Slate node right after
 * deserialization and never reaches the editor, KaTeX or disk. Private-use
 * code points cannot collide with formula content or prose.
 */
const TEX_DELIMITER_MARK: Record<TexDelimiter, string> = {
	bracket: "\uE000",
	paren: "\uE001",
};

/** Mark character for `delimiter`, placed just inside the dollar delimiter. */
export function texDelimiterMarker(delimiter: TexDelimiter): string {
	return TEX_DELIMITER_MARK[delimiter];
}

/** Split a deserialized `texExpression` into its TeX and original delimiter. */
export function readTexDelimiter(tex: string): {
	tex: string;
	delimiter?: TexDelimiter;
} {
	if (tex.startsWith(TEX_DELIMITER_MARK.bracket)) {
		return { tex: tex.slice(1), delimiter: "bracket" };
	}
	if (tex.startsWith(TEX_DELIMITER_MARK.paren)) {
		return { tex: tex.slice(1), delimiter: "paren" };
	}
	return { tex };
}

/**
 * True when a marker survived outside a math node: the normalized shape did not
 * parse (e.g. an indented, code-block-looking region), so it is visible text
 * now and the markers must be dropped before the editor or a save sees them.
 */
export function hasTexDelimiterMark(text: string): boolean {
	return (
		text.includes(TEX_DELIMITER_MARK.bracket) ||
		text.includes(TEX_DELIMITER_MARK.paren)
	);
}

/** Remove leaked markers from text that did not become math. */
export function stripTexDelimiterMarks(text: string): string {
	return hasTexDelimiterMark(text) ? text.replace(/[\uE000\uE001]/g, "") : text;
}

/**
 * Place the marker at the start of a fence's first body line, after the
 * blockquote/indent prefix that `fenceDisplayMath` repeats on every line, so
 * the parsed `texExpression` starts with it.
 */
function markFenceFirstLine(fence: string, marker: string): string {
	const bodyStart = fence.indexOf("\n") + 1;
	if (bodyStart === 0) return fence;
	const body = fence.slice(bodyStart);
	const prefix = /^[ \t]*(?:>[ \t]?)*/.exec(body)?.[0] ?? "";
	return `${fence.slice(0, bodyStart)}${prefix}${marker}${body.slice(prefix.length)}`;
}

/**
 * Normalize TeX math delimiters in a note body before Plate deserialization.
 *
 * `remark-math` only understands `$…$` / `$$…$$`. Notes imported from LLMs,
 * pandoc or Cool Papers instead use `\[…\]` (display) and `\(…\)` (inline),
 * which CommonMark silently degrades to plain text, and a single-line
 * `$$…$$` that occupies its own line is parsed as *inline* math, where KaTeX
 * rejects `\tag`. Rewrite those shapes to the canonical dollar forms, keeping
 * an invisible marker of the original delimiter so saving writes it back.
 *
 * Only the three delimiter shapes are touched. Notes round-trip back to disk,
 * so the agent-only rewrites in `normalizeMarkdownMath` (bare-command
 * wrapping, `\newcommand` expansion, `\label` numbering) must not apply here.
 */
export function normalizeNoteMarkdownMath(source: string): string {
	if (!source?.includes("\\") && !source.includes("$$")) return source;
	const literal = noteLiteralRanges(source);
	let literalIndex = 0;
	return source.replace(
		NOTE_MATH,
		(
			match,
			display: string | undefined,
			bracket: string | undefined,
			paren: string | undefined,
			offset: number,
			whole: string,
		) => {
			while (
				literalIndex < literal.length &&
				(literal[literalIndex]?.end ?? 0) <= offset
			) {
				literalIndex += 1;
			}
			const range = literal[literalIndex];
			if (range && offset + match.length > range.start) return match;
			if (bracket !== undefined) {
				if (!bracket.trim()) return match;
				const marker = texDelimiterMarker("bracket");
				const fence = fenceDisplayMath(whole, offset, match.length, bracket);
				return fence
					? markFenceFirstLine(fence, marker)
					: `$$${marker}${bracket.trim()}$$`;
			}
			if (paren !== undefined) {
				return `$${texDelimiterMarker("paren")}${paren}$`;
			}
			if (display !== undefined) {
				if (!display.trim()) return match;
				// Already a fenced block: leave it byte-identical (also keeps CRLF
				// notes untouched) instead of re-emitting the fence.
				if (/^\$\$[ \t]*\r?\n[\s\S]*\r?\n\$\$$/.test(match)) {
					return match;
				}
				// Mid-sentence `$$…$$` is already parsed as inline math; only a
				// block that owns its line needs re-fencing, and leaving the rest
				// byte-identical keeps stray/unpaired `$$` from being rewritten.
				return fenceDisplayMath(whole, offset, match.length, display) ?? match;
			}
			return match;
		},
	);
}
