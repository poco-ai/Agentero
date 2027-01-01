import { latexLanguage } from "codemirror-lang-latex";
import type { BibEntry } from "@/lib/bibtex/parse";

/** Blank comments and verbatim contents while preserving source offsets. */
export function texSourceCode(source: string): string {
	const visible = source.split("");
	latexLanguage.parser.parse(source).iterate({
		enter(node) {
			if (!/Comment|Verbatim|VerbContent|LstInline/.test(node.name)) return;
			for (let i = node.from; i < node.to; i += 1)
				if (visible[i] !== "\n") visible[i] = " ";
			return false;
		},
	});
	return visible.join("");
}

function unsafeBibliographyPath(value: string): boolean {
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		if (code <= 0x1f || code === 0x7f || character === "{" || character === "}")
			return true;
	}
	return false;
}

/**
 * A bibliography path the project can open. Absolute paths, URLs and a `..`
 * that leaves the project are dropped; a missing extension becomes `.bib`.
 */
export function bibliographyFilePath(raw: string): string | null {
	const value = raw.trim().replaceAll("\\", "/");
	if (!value || unsafeBibliographyPath(value)) return null;
	if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
	if (value.startsWith("/") || /^[A-Za-z]:\//.test(value)) return null;
	const parts: string[] = [];
	for (const part of value.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (!parts.length) return null;
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	const joined = parts.join("/");
	if (!joined) return null;
	if (/\.[A-Za-z0-9]+$/.test(joined))
		return /\.bib$/i.test(joined) ? joined : null;
	return `${joined}.bib`;
}

/** Biblatex when the preamble loads it or calls `\addbibresource`. */
export function bibliographyKind(source: string): "biblatex" | "bibtex" | null {
	const code = texSourceCode(source);
	if (
		/\\addbibresource\b/.test(code) ||
		/\\usepackage(?:\s*\[[^\]]*\])?\s*\{[^}]*\bbiblatex\b/.test(code)
	)
		return "biblatex";
	if (
		/\\bibliography\b/.test(code) ||
		/\\begin\s*\{thebibliography\}/.test(code)
	)
		return "bibtex";
	return null;
}

/** Declared bibliography targets include resources that have not been created yet. */
export function declaredTexBibliographies(source: string): string[] {
	const targets: string[] = [];
	for (const match of texSourceCode(source).matchAll(
		/\\(bibliography|addbibresource)\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}/g,
	)) {
		const parts =
			match[1] === "bibliography" ? match[2].split(",") : [match[2]];
		for (const part of parts) {
			const target = bibliographyFilePath(part);
			if (target) targets.push(target);
		}
	}
	return targets;
}

export function texGroup(
	code: string,
	start: number,
	open: string,
	close: string,
): { text: string; end: number } | null {
	if (code[start] !== open) return null;
	let depth = 1;
	let braces = 0;
	for (let i = start + 1; i < code.length; i += 1) {
		if (code[i] === "\\") {
			i += 1;
			continue;
		}
		if (open === "[") {
			if (code[i] === "{") braces += 1;
			else if (code[i] === "}") braces = Math.max(0, braces - 1);
		}
		if (braces) continue;
		if (code[i] === open) depth += 1;
		else if (code[i] === close && --depth === 0)
			return { text: code.slice(start + 1, i), end: i + 1 };
	}
	return null;
}

/** Inline bibliographies share the same completion/definition model as .bib entries. */
export function parseTexBibitems(source: string): BibEntry[] {
	const code = texSourceCode(source);
	const entries: BibEntry[] = [];
	for (const environment of code.matchAll(
		/\\begin\s*\{thebibliography\}[\s\S]*?\\end\s*\{thebibliography\}/g,
	)) {
		const start = environment.index ?? 0;
		const bodyEnd = start + environment[0].lastIndexOf("\\end");
		const items: { key: string; from: number; bodyFrom: number }[] = [];
		for (const item of environment[0].matchAll(/\\bibitem(?=[\s[{])/g)) {
			let pos = start + (item.index ?? 0) + item[0].length;
			while (/\s/.test(code[pos] ?? "") && pos < bodyEnd) pos += 1;
			if (code[pos] === "[") {
				const label = texGroup(code, pos, "[", "]");
				if (!label) continue;
				pos = label.end;
				while (/\s/.test(code[pos] ?? "") && pos < bodyEnd) pos += 1;
			}
			const key = texGroup(code, pos, "{", "}");
			if (key?.text.trim())
				items.push({
					key: key.text.trim(),
					from: start + (item.index ?? 0),
					bodyFrom: key.end,
				});
		}
		for (let index = 0; index < items.length; index += 1) {
			const item = items[index];
			const to = items[index + 1]?.from ?? bodyEnd;
			const raw = code.slice(item.bodyFrom, to);
			const preview = raw
				.replace(/\\[A-Za-z]+\*?/g, " ")
				.replace(/[{}]/g, "")
				.replace(/~/g, " ")
				.replace(/\s+/g, " ")
				.trim();
			const year = /\b(?:19|20)\d{2}\b/.exec(preview)?.[0];
			const doi = /\b10\.\d{4,9}\/[^\s{}]+/i
				.exec(raw)?.[0]
				?.replace(/[.,;]+$/, "");
			const eprint = /arxiv\s*:\s*(\d{4}\.\d{4,5}(?:v\d+)?)/i.exec(
				preview,
			)?.[1];
			entries.push({
				key: item.key,
				kind: "bibitem",
				from: item.from,
				to,
				fields: {
					title: preview,
					...(year ? { year } : {}),
					...(doi ? { doi } : {}),
					...(eprint ? { eprint } : {}),
				},
			});
		}
	}
	return entries;
}

export type TexCiteKeySpan = {
	key: string;
	from: number;
	to: number;
};

const CITE_COMMANDS = new Set([
	"cite",
	"citep",
	"citet",
	"citealp",
	"citealt",
	"citeauthor",
	"citeyear",
	"citeyearpar",
	"citenum",
	"citeonline",
	"citetext",
	"parencite",
	"textcite",
	"autocite",
	"footcite",
	"footcitetext",
	"fullcite",
	"footfullcite",
	"supercite",
	"smartcite",
	"nocite",
	"cites",
	"parencites",
	"textcites",
	"autocites",
	"footcites",
	"supercites",
	"smartcites",
]);

const MULTI_CITE_COMMANDS = new Set([
	"cites",
	"parencites",
	"textcites",
	"autocites",
	"footcites",
	"supercites",
	"smartcites",
]);

function isAsciiLetter(code: number): boolean {
	return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isEscapedBackslash(code: string, index: number): boolean {
	let slashes = 0;
	let i = index;
	while (i > 0 && code.charCodeAt(i - 1) === 0x5c /* \ */) {
		slashes += 1;
		i -= 1;
	}
	return slashes % 2 === 1;
}

function skipWs(code: string, pos: number): number {
	while (pos < code.length && /\s/.test(code[pos] ?? "")) pos += 1;
	return pos;
}

/**
 * Scan every `\cite*{k1, k2}` (including natbib, BibLaTeX, capitalized,
 * optional-arg, and multi-group `\cites[p.1]{k1}[p.2]{k2}`) key span in O(N)
 * time over comment/verbatim-blanked TeX source (`texSourceCode(source)`).
 */
export function texCiteKeys(code: string): TexCiteKeySpan[] {
	const out: TexCiteKeySpan[] = [];
	const len = code.length;
	let i = 0;

	while (i < len) {
		if (code.charCodeAt(i) !== 0x5c /* \ */ || isEscapedBackslash(code, i)) {
			i += 1;
			continue;
		}
		const nameStart = i + 1;
		let nameEnd = nameStart;
		while (nameEnd < len && isAsciiLetter(code.charCodeAt(nameEnd))) {
			nameEnd += 1;
		}
		if (nameEnd === nameStart) {
			i += 1;
			continue;
		}
		const cmdLower = code.slice(nameStart, nameEnd).toLowerCase();
		if (!CITE_COMMANDS.has(cmdLower)) {
			i = nameEnd;
			continue;
		}
		let pos = nameEnd;
		if (pos < len && code[pos] === "*") pos += 1;
		const multi = MULTI_CITE_COMMANDS.has(cmdLower);
		const isNocite = cmdLower === "nocite";

		let groups = 0;
		for (;;) {
			const groupStart = pos;
			pos = skipWs(code, pos);
			// BibLaTeX multi-cite accepts up to two global `(pre)(post)` args before the first group.
			if (multi && groups === 0) {
				for (let p = 0; p < 2; p += 1) {
					if (code[pos] !== "(") break;
					const paren = texGroup(code, pos, "(", ")");
					if (!paren) break;
					pos = skipWs(code, paren.end);
				}
			}
			// Up to two optional `[pre][post]` arguments.
			let optFailed = false;
			for (let o = 0; o < 2; o += 1) {
				if (code[pos] !== "[") break;
				const bracket = texGroup(code, pos, "[", "]");
				if (!bracket) {
					optFailed = true;
					break;
				}
				pos = skipWs(code, bracket.end);
			}
			if (optFailed || code[pos] !== "{") {
				pos = groupStart;
				break;
			}
			const brace = texGroup(code, pos, "{", "}");
			if (!brace) {
				pos = groupStart;
				break;
			}
			const innerStart = pos + 1;
			const innerEnd = brace.end - 1;
			let segStart = innerStart;
			for (let k = innerStart; k <= innerEnd; k += 1) {
				if (k < innerEnd && code[k] !== ",") continue;
				let from = segStart;
				let to = k;
				while (from < to && /\s/.test(code[from] ?? "")) from += 1;
				while (to > from && /\s/.test(code[to - 1] ?? "")) to -= 1;
				if (to > from) {
					const key = code.slice(from, to);
					if (!(isNocite && key === "*")) {
						out.push({ key, from, to });
					}
				}
				segStart = k + 1;
			}
			groups += 1;
			pos = brace.end;
			if (!multi) break;
		}
		i = Math.max(pos, nameEnd);
	}

	return out;
}
