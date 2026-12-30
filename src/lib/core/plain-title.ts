/**
 * Readable text and rich inline segments for an outline title or BibTeX field.
 * Formatting commands unwrap, accents become characters, math stays intact
 * for KaTeX, and inline code commands become dedicated code segments. Unknown
 * commands stay so icon macros in a heading are not eaten.
 */

export type TexTitleSegment =
	| { kind: "text"; value: string }
	| { kind: "math"; value: string }
	| { kind: "code"; value: string };

const FORMATTING = new Set([
	"emph",
	"textbf",
	"textit",
	"texttt",
	"textrm",
	"textsf",
	"textsc",
	"textsl",
	"textmd",
	"textup",
	"textnormal",
	"textlf",
	"underline",
	"mbox",
	"hbox",
	"bm",
	"boldsymbol",
	"mathbf",
	"mathit",
	"mathrm",
	"mathsf",
	"mathtt",
	"text",
	"lowercase",
	"uppercase",
	"MakeUppercase",
	"MakeLowercase",
	"MakeTextUppercase",
	"MakeTextLowercase",
	"small",
	"footnotesize",
	"scriptsize",
	"tiny",
	"large",
	"Large",
	"LARGE",
	"huge",
	"Huge",
]);

const CODE_COMMANDS = new Set(["texttt", "code", "inlinecode"]);

const ACCENT: Record<string, string> = {
	"`": "\u0300",
	"'": "\u0301",
	"^": "\u0302",
	"~": "\u0303",
	"=": "\u0304",
	u: "\u0306",
	".": "\u0307",
	'"': "\u0308",
	r: "\u030a",
	H: "\u030b",
	v: "\u030c",
	d: "\u0323",
	c: "\u0327",
	k: "\u0328",
	b: "\u0331",
};

const LETTER: Record<string, string> = {
	ae: "æ",
	AE: "Æ",
	oe: "œ",
	OE: "Œ",
	aa: "å",
	AA: "Å",
	ss: "ß",
	SS: "SS",
	o: "ø",
	O: "Ø",
	l: "ł",
	L: "Ł",
	dh: "ð",
	DH: "Ð",
	th: "þ",
	TH: "Þ",
	dj: "đ",
	DJ: "Đ",
	ng: "ŋ",
	NG: "Ŋ",
	i: "ı",
	j: "ȷ",
};

const ESCAPED_CHARS: Record<string, string> = {
	_: "_",
	"%": "%",
	"&": "&",
	"#": "#",
	$: "$",
	"{": "{",
	"}": "}",
};

const TEXT_SYMBOLS: Record<string, string> = {
	textunderscore: "_",
	textbackslash: "\\",
	textasciitilde: "~",
	textasciicircum: "^",
	textquotedbl: '"',
	textquotesingle: "'",
	ldots: "…",
	dots: "…",
	textellipsis: "…",
	LaTeX: "LaTeX",
	TeX: "TeX",
	quad: " ",
	qquad: " ",
	deg: "°",
	degree: "°",
	textdegree: "°",
	textendash: "–",
	textemdash: "—",
	texttimes: "×",
	textpm: "±",
	textmu: "μ",
	textminus: "−",
	textless: "<",
	textgreater: ">",
	textbar: "|",
	textperiodcentered: "·",
	textbullet: "•",
	textcopyright: "©",
	textregistered: "®",
	texttrademark: "™",
	textquotedblleft: "“",
	textquotedblright: "”",
	textquoteleft: "‘",
	textquoteright: "’",
	cdots: "⋯",
	times: "×",
	pm: "±",
	mp: "∓",
	cdot: "·",
	approx: "≈",
	leq: "≤",
	le: "≤",
	geq: "≥",
	ge: "≥",
	neq: "≠",
	ne: "≠",
	infty: "∞",
	rightarrow: "→",
	to: "→",
	leftarrow: "←",
	leftrightarrow: "↔",
	Rightarrow: "⇒",
};

const TEX_TITLE_MACRO = /\\(?:[A-Za-z]+|["'^`~=.$&_%#{}])/;

/** True when `text` contains a TeX command, accent, or escaped literal. */
export function hasTexTitleMacro(text: string): boolean {
	return Boolean(text) && TEX_TITLE_MACRO.test(text);
}

const RICH_THIN_SPACES: Record<string, string> = {
	" ": " ",
	",": " ",
	";": " ",
	":": " ",
	"!": "",
};

function skipSpace(text: string, index: number): number {
	let cursor = index;
	while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
	return cursor;
}

function isEscaped(text: string, at: number): boolean {
	let start = at;
	while (start > 0 && text[start - 1] === "\\") start -= 1;
	return (at - start) % 2 === 1;
}

function readGroup(
	text: string,
	open: number,
): { inner: string; end: number } | null {
	if (text[open] !== "{") return null;
	let depth = 0;
	for (let index = open; index < text.length; index += 1) {
		const character = text[index];
		if (character === "\\") {
			index += 1;
			continue;
		}
		if (character === "{") depth += 1;
		else if (character === "}") {
			depth -= 1;
			if (depth === 0)
				return { inner: text.slice(open + 1, index), end: index + 1 };
		}
	}
	return null;
}

function readBrackets(text: string, index: number): number {
	let cursor = skipSpace(text, index);
	while (text[cursor] === "[") {
		const close = text.indexOf("]", cursor);
		if (close < 0) return cursor;
		cursor = skipSpace(text, close + 1);
	}
	return cursor;
}

function commandName(
	text: string,
	index: number,
): { name: string; end: number } | null {
	const character = text[index];
	if (!character) return null;
	if (/[A-Za-z]/.test(character)) {
		let end = index + 1;
		while (end < text.length && /[A-Za-z]/.test(text[end] ?? "")) end += 1;
		return { name: text.slice(index, end), end };
	}
	return { name: character, end: index + 1 };
}

function compose(mark: string, base: string): string {
	// TeX puts accents on the dotless letters: \'\i is í.
	const trimmed = base.trim().replace(/^ı/, "i").replace(/^ȷ/, "j");
	if (!trimmed) return "";
	return `${trimmed[0]}${mark}${trimmed.slice(1)}`;
}

function findDollarCloser(text: string, from: number, close: string): number {
	for (let i = from; i <= text.length - close.length; i += 1) {
		if (!text.startsWith(close, i) || isEscaped(text, i)) continue;
		if (close === "$" && text[i + 1] === "$") continue;
		return i;
	}
	return -1;
}

function readMathSpan(
	text: string,
	at: number,
): { raw: string; body: string; end: number } | null {
	if (text[at] === "$") {
		const display = text[at + 1] === "$";
		const close = display ? "$$" : "$";
		const bodyStart = at + close.length;
		const closeAt = findDollarCloser(text, bodyStart, close);
		if (closeAt < 0) return null;
		const end = closeAt + close.length;
		return {
			raw: text.slice(at, end),
			body: text.slice(bodyStart, closeAt),
			end,
		};
	}
	if (text.startsWith("\\(", at) || text.startsWith("\\[", at)) {
		const close = text[at + 1] === "(" ? "\\)" : "\\]";
		const bodyStart = at + 2;
		const closeAt = text.indexOf(close, bodyStart);
		if (closeAt < 0) return null;
		const end = closeAt + 2;
		return {
			raw: text.slice(at, end),
			body: text.slice(bodyStart, closeAt),
			end,
		};
	}
	return null;
}

function readDelimitedVerbatim(
	text: string,
	index: number,
	skipWhitespace: boolean,
): { body: string; end: number } | null {
	const start = skipWhitespace ? skipSpace(text, index) : index;
	const delim = text[start];
	if (!delim) return null;
	if (skipWhitespace && delim === "{") {
		const group = readGroup(text, start);
		return group ? { body: group.inner, end: group.end } : null;
	}
	const close = text.indexOf(delim, start + 1);
	if (close < 0) return null;
	return { body: text.slice(start + 1, close), end: close + 1 };
}

function readCodeText(text: string): string {
	let value = "";
	let index = 0;
	while (index < text.length) {
		const character = text[index];
		if (character !== "\\") {
			value += character;
			index += 1;
			continue;
		}
		if (text[index + 1] === "\\") {
			value += "\\";
			index += 2;
			continue;
		}
		const command = commandName(text, index + 1);
		if (!command) {
			value += "\\";
			index += 1;
			continue;
		}
		const escaped = ESCAPED_CHARS[command.name];
		if (escaped !== undefined) {
			value += escaped;
			index = command.end;
			continue;
		}
		const symbol = TEXT_SYMBOLS[command.name];
		if (symbol !== undefined && !/[A-Za-z]/.test(text[command.end] ?? "")) {
			value += symbol;
			index = command.end;
			continue;
		}
		if (command.name === " ") {
			value += " ";
			index = command.end;
			continue;
		}
		const accent = ACCENT[command.name];
		if (accent) {
			const cursor = skipSpace(text, command.end);
			if (text[cursor] === "{") {
				const group = readGroup(text, cursor);
				if (group) {
					value += compose(accent, readCodeText(group.inner));
					index = group.end;
					continue;
				}
			}
			const base = text[cursor];
			if (base && !/\s/.test(base)) {
				value += compose(accent, base);
				index = cursor + 1;
				continue;
			}
		}
		const letter = LETTER[command.name];
		if (letter && !/[A-Za-z]/.test(text[command.end] ?? "")) {
			value += letter;
			index = command.end;
			continue;
		}
		if (FORMATTING.has(command.name)) {
			const cursor = readBrackets(text, command.end);
			const group = text[cursor] === "{" ? readGroup(text, cursor) : null;
			if (group) {
				value += readCodeText(group.inner);
				index = group.end;
				continue;
			}
		}
		value += `\\${command.name}`;
		index = command.end;
	}
	return value.replace(/\s+/g, " ").normalize("NFC");
}

function pushSegment(
	out: TexTitleSegment[],
	kind: TexTitleSegment["kind"],
	value: string,
): void {
	if (!value) return;
	if (kind === "text") {
		const last = out.at(-1);
		if (last?.kind === "text") {
			last.value += value;
			return;
		}
	}
	out.push({ kind, value });
}

function walkTitle(text: string, out: TexTitleSegment[], rich: boolean): void {
	let index = 0;
	while (index < text.length) {
		const character = text[index];
		if (character === "$") {
			const math = readMathSpan(text, index);
			if (math) {
				if (rich) {
					const body = math.body.trim();
					if (body) pushSegment(out, "math", body);
				} else {
					// Preserve math commands verbatim in plain mode so `\mathbf`,
					// `\mathrm`, and `\text` are not stripped out of formulas.
					pushSegment(out, "text", math.raw);
				}
				index = math.end;
				continue;
			}
			pushSegment(out, "text", character);
			index += 1;
			continue;
		}
		if (rich && character === "~") {
			pushSegment(out, "text", " ");
			index += 1;
			continue;
		}
		if (rich && character === "{") {
			const group = readGroup(text, index);
			if (group) {
				const inner: TexTitleSegment[] = [];
				walkTitle(group.inner, inner, rich);
				const unchanged =
					inner.length === 1 &&
					inner[0]?.kind === "text" &&
					inner[0].value === group.inner;
				if (inner.length > 0 && !unchanged) {
					for (const segment of inner) {
						pushSegment(out, segment.kind, segment.value);
					}
					index = group.end;
					continue;
				}
			}
		}
		if (character !== "\\") {
			pushSegment(out, "text", character ?? "");
			index += 1;
			continue;
		}
		if (text[index + 1] === "(" || text[index + 1] === "[") {
			const math = readMathSpan(text, index);
			if (math) {
				if (rich) {
					const body = math.body.trim();
					if (body) pushSegment(out, "math", body);
				} else {
					pushSegment(out, "text", math.raw);
				}
				index = math.end;
				continue;
			}
		}
		if (text[index + 1] === "\\") {
			if (rich) {
				let end = index + 2;
				if (text[end] === "*") end += 1;
				end = readBrackets(text, end);
				pushSegment(out, "text", " ");
				index = end;
			} else {
				pushSegment(out, "text", "\\\\");
				index += 2;
			}
			continue;
		}
		const command = commandName(text, index + 1);
		if (!command) {
			pushSegment(out, "text", "\\");
			index += 1;
			continue;
		}
		if (command.name === "verb") {
			const star = text[command.end] === "*" ? 1 : 0;
			const verbatim = readDelimitedVerbatim(text, command.end + star, false);
			if (verbatim) {
				pushSegment(out, rich ? "code" : "text", verbatim.body);
				index = verbatim.end;
				continue;
			}
		}
		if (command.name === "lstinline") {
			const cursor = readBrackets(text, command.end);
			const verbatim = readDelimitedVerbatim(text, cursor, true);
			if (verbatim) {
				pushSegment(out, rich ? "code" : "text", verbatim.body);
				index = verbatim.end;
				continue;
			}
		}
		if (command.name === "mintinline") {
			let cursor = readBrackets(text, command.end);
			const lang = text[cursor] === "{" ? readGroup(text, cursor) : null;
			if (lang) {
				cursor = skipSpace(text, lang.end);
				const verbatim = readDelimitedVerbatim(text, cursor, true);
				if (verbatim) {
					pushSegment(out, rich ? "code" : "text", verbatim.body);
					index = verbatim.end;
					continue;
				}
			}
		}
		if (command.name === "texorpdfstring") {
			const first = readGroup(text, skipSpace(text, command.end));
			const second = first && readGroup(text, skipSpace(text, first.end));
			if (first && second) {
				const chosen = rich
					? first.inner
					: second.inner.trim()
						? second.inner
						: first.inner;
				walkTitle(chosen, out, rich);
				index = second.end;
				continue;
			}
		}
		if (command.name === "href") {
			const url = readGroup(text, readBrackets(text, command.end));
			const label = url && readGroup(text, skipSpace(text, url.end));
			if (url && label) {
				walkTitle(label.inner, out, rich);
				index = label.end;
				continue;
			}
		}
		if (command.name === "url") {
			const group = readGroup(text, skipSpace(text, command.end));
			if (group) {
				pushSegment(out, rich ? "code" : "text", readCodeText(group.inner));
				index = group.end;
				continue;
			}
		}
		if (command.name === "textcolor" || command.name === "colorbox") {
			const color = readGroup(text, readBrackets(text, command.end));
			const body = color && readGroup(text, skipSpace(text, color.end));
			if (color && body) {
				walkTitle(body.inner, out, rich);
				index = body.end;
				continue;
			}
		}
		if (rich && CODE_COMMANDS.has(command.name)) {
			const cursor = readBrackets(text, command.end);
			const group = text[cursor] === "{" ? readGroup(text, cursor) : null;
			if (group) {
				pushSegment(out, "code", readCodeText(group.inner));
				index = group.end;
				continue;
			}
		}
		const accent = ACCENT[command.name];
		if (accent) {
			const cursor = skipSpace(text, command.end);
			if (text[cursor] === "{") {
				const group = readGroup(text, cursor);
				if (group) {
					const inner: TexTitleSegment[] = [];
					walkTitle(group.inner, inner, false);
					pushSegment(
						out,
						"text",
						compose(accent, inner.map((s) => s.value).join("")),
					);
					index = group.end;
					continue;
				}
			}
			const base = text[cursor];
			const dotless = base === "\\" ? commandName(text, cursor + 1) : undefined;
			if (dotless?.name === "i" || dotless?.name === "j") {
				pushSegment(out, "text", compose(accent, dotless.name));
				index = dotless.end;
				continue;
			}
			if (base && !/\s/.test(base)) {
				pushSegment(out, "text", compose(accent, base));
				index = cursor + 1;
				continue;
			}
		}
		const letter = LETTER[command.name];
		if (letter && !/[A-Za-z]/.test(text[command.end] ?? "")) {
			pushSegment(out, "text", letter);
			index = command.end;
			continue;
		}
		if (rich) {
			const escaped = ESCAPED_CHARS[command.name];
			if (escaped !== undefined) {
				pushSegment(out, "text", escaped);
				index = command.end;
				continue;
			}
			const symbol = TEXT_SYMBOLS[command.name];
			if (symbol !== undefined && !/[A-Za-z]/.test(text[command.end] ?? "")) {
				pushSegment(out, "text", symbol);
				index = command.end;
				continue;
			}
			const thinSpace = RICH_THIN_SPACES[command.name];
			if (thinSpace !== undefined) {
				pushSegment(out, "text", thinSpace);
				index = command.end;
				continue;
			}
		} else if (CODE_COMMANDS.has(command.name)) {
			const cursor = readBrackets(text, command.end);
			const group = text[cursor] === "{" ? readGroup(text, cursor) : null;
			if (group) {
				pushSegment(out, "text", readCodeText(group.inner));
				index = group.end;
				continue;
			}
		}
		if (FORMATTING.has(command.name)) {
			const cursor = readBrackets(text, command.end);
			const group = text[cursor] === "{" ? readGroup(text, cursor) : null;
			if (group) {
				walkTitle(group.inner, out, rich);
				index = group.end;
				continue;
			}
		}
		pushSegment(out, "text", `\\${command.name}`);
		index = command.end;
	}
}

function normalizeSegments(segments: TexTitleSegment[]): TexTitleSegment[] {
	const out: TexTitleSegment[] = [];
	for (const segment of segments) {
		if (segment.kind !== "text") {
			out.push(segment);
			continue;
		}
		const collapsed = segment.value.replace(/\s+/g, " ").normalize("NFC");
		if (!collapsed) continue;
		const last = out.at(-1);
		if (last?.kind === "text") {
			last.value = `${last.value}${collapsed}`.replace(/\s+/g, " ");
		} else {
			out.push({ kind: "text", value: collapsed });
		}
	}
	if (out[0]?.kind === "text") {
		out[0].value = out[0].value.trimStart();
		if (!out[0].value) out.shift();
	}
	const last = out.at(-1);
	if (last?.kind === "text") {
		last.value = last.value.trimEnd();
		if (!last.value) out.pop();
	}
	return out;
}

/**
 * Parse a LaTeX heading or caption into renderable text, inline math, and
 * inline code segments. Unknown macros stay visible.
 */
export function parseTexTitle(text: string): TexTitleSegment[] {
	const segments: TexTitleSegment[] = [];
	walkTitle(text, segments, true);
	return normalizeSegments(segments);
}

/** One display line. Math stays intact; unknown commands are left in place. */
export function plainTexTitle(text: string): string {
	const segments: TexTitleSegment[] = [];
	walkTitle(text, segments, false);
	return segments
		.map((segment) => segment.value)
		.join("")
		.replace(/\s+/g, " ")
		.trim()
		.normalize("NFC");
}
