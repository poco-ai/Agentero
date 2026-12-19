import type { Extension } from "mdast-util-from-markdown";
import type { Processor } from "unified";
import { texDelimiterMarker } from "@/lib/math/markdown";
import { parseObsidianCallouts } from "./callout";
import { expandHtmlBlocks, type NoteNode } from "./html";

interface Range {
	start: number;
	end: number;
}
interface Edit extends Range {
	value: string;
	reparseTail?: boolean;
}

const literalTypes = new Set([
	"inlineCode",
	"code",
	"math",
	"inlineMath",
	"html",
	"wikiLink",
	"embed",
	"definition",
	"image",
	"imageReference",
]);
const alternateDelimiter =
	/(?<!\\)((?:\\\\)*)\\(?:\[([\s\S]*?)\\\]|\(([\s\S]*?)\\\))/g;
const extraBlankLine = /(?:^|\n)[ \t]*\n[ \t]*(?:\n|$)/;

// remark-math can end a math node at its container boundary without seeing a
// closing fence. Observe the actual token, including quote/list indentation.
const closingFence: Extension = {
	enter: {
		mathFlowFenceSequence() {
			if (!this.data.mathFlowInside) return;
			const equation = this.stack.find((node) => node.type === "math");
			if (equation)
				equation.data = {
					...equation.data,
					noteClosed: true,
				} as typeof equation.data;
		},
	},
};

function displayFence(
	source: string,
	start: number,
	end: number,
	body: string,
): string | undefined {
	const lineStart = source.lastIndexOf("\n", start - 1) + 1;
	const prefix = source.slice(lineStart, start);
	const newline = source.indexOf("\n", end);
	if (
		!/^[ \t>]*$/.test(prefix) ||
		source.slice(end, newline < 0 ? source.length : newline).trim()
	)
		return;
	return (
		"$$\n" +
		body
			.split("\n")
			.map((line) => prefix + line)
			.join("\n") +
		"\n" +
		prefix +
		"$$"
	);
}

/** Scan only gaps between mdast literals for non-CommonMark TeX delimiters. */
function addAlternateDelimiters(
	source: string,
	start: number,
	end: number,
	edits: Edit[],
) {
	const gap = source.slice(start, end);
	for (const match of gap.matchAll(alternateDelimiter)) {
		const from = start + match.index + match[1].length,
			to = start + match.index + match[0].length;
		const bracket = match[2] !== undefined;
		const inner = bracket ? match[2] : match[3];
		if (!inner.trim()) continue;
		const marker = texDelimiterMarker(bracket ? "bracket" : "paren");
		if (!bracket) {
			edits.push({ start: from, end: to, value: `$${marker}${inner}$` });
			continue;
		}
		// Remove only the container prefix on continuation lines, never a TeX '>'
		// in the formula itself. displayFence supplies it again for the parser.
		const prefix = source.slice(source.lastIndexOf("\n", from - 1) + 1, from);
		const body = inner
			.split("\n")
			.map((line, i) =>
				i && prefix && line.startsWith(prefix)
					? line.slice(prefix.length)
					: line,
			)
			.join("\n")
			.trim();
		const marked = marker + body;
		edits.push({
			start: from,
			end: to,
			value: displayFence(source, from, to, marked) ?? `$$${marked}$$`,
		});
	}
}

/** An attached opening delimiter can be read as flow metadata. Ask the same
 * parser to read it in phrasing context, keeping list/quote continuations. */
function attachedDisplayMath(
	source: string,
	start: number,
	end: number,
	parse: (text: string) => NoteNode,
): Edit | undefined {
	if (!/^\$\$[^\s$]/.test(source.slice(start, start + 3))) return;
	const offset = start + 2;
	let node: NoteNode | undefined = parse(
		`${source.slice(0, start)}x ${source.slice(start, end)}`,
	);
	while (node?.children) {
		node = node.children.find(
			(child) =>
				(child.position?.start.offset ?? Infinity) <= offset &&
				(child.position?.end.offset ?? 0) > offset,
		);
	}
	const close = node?.position?.end.offset;
	if (
		node?.type !== "inlineMath" ||
		node.position?.start.offset !== offset ||
		close === undefined
	)
		return;
	const to = close - 2;
	// A standalone closing fence belongs to ordinary flow math with metadata.
	const closingLine = source.slice(
		source.lastIndexOf("\n", to - 3) + 1,
		to - 2,
	);
	if (!closingLine.replace(/^[>\s]*/, "")) return;
	const value = displayFence(source, start, to, node.value ?? "");
	if (value) return { start, end: to, value, reparseTail: true };
}

function mathEdits(
	tree: NoteNode,
	source: string,
	parse: (text: string) => NoteNode,
): Edit[] {
	const edits: Edit[] = [];
	const alternate = /\\[[(]/.test(source);
	let cursor = 0;
	function protect(start: number, end: number) {
		if (alternate) addAlternateDelimiters(source, cursor, start, edits);
		cursor = end;
	}
	function visit(node: NoteNode) {
		const start = node.position?.start.offset,
			end = node.position?.end.offset;
		if (start === undefined || end === undefined) return;
		if (literalTypes.has(node.type)) {
			protect(start, end);
			if (node.type === "math") {
				const attached = attachedDisplayMath(source, start, end, parse);
				if (attached) edits.push(attached);
				else if (!node.data?.noteClosed)
					edits.push({ start, end: start, value: "\\" });
			}
			if (
				node.type === "inlineMath" &&
				node.position?.start.line === node.position?.end.line &&
				source.startsWith("$$", start) &&
				!source.startsWith("$$$", start)
			) {
				const fence = displayFence(source, start, end, node.value ?? "");
				if (fence) edits.push({ start, end, value: fence });
			}
			return;
		}
		// Alternate delimiters are allowed in link labels. The destination and
		// title belong to the link and must never be rewritten as TeX.
		const children = node.children ?? [];
		const link = node.type === "link" || node.type === "linkReference";
		if (link) protect(start, children[0]?.position?.start.offset ?? end);
		for (const child of children) visit(child);
		if (link) protect(children.at(-1)?.position?.end.offset ?? end, end);
	}
	visit(tree);
	if (alternate) addAlternateDelimiters(source, cursor, source.length, edits);
	return edits;
}

const blockContainers = new Set([
	"root",
	"blockquote",
	"list",
	"listItem",
	"footnoteDefinition",
	"containerDirective",
]);

/** The parser already separates blocks from literal content. Restore empty
 * paragraphs only in the physical whitespace between those blocks. */
function preserveBlanks(parent: NoteNode, source: string) {
	const children = parent.children;
	if (!children || !blockContainers.has(parent.type)) return;
	const out: NoteNode[] = [];
	let previous: NoteNode | undefined;
	for (let i = 0; i <= children.length; i++) {
		const next = children[i];
		if (parent.type === "root" || (previous && next)) {
			const from = previous?.position?.end.offset ?? 0;
			const to = next?.position?.start.offset ?? source.length;
			const lines = source.slice(from, to).split("\n");
			if (previous) lines.shift();
			if (next) lines.pop();
			let blanks = 0;
			for (const line of lines) {
				blanks = line.trim() === "" ? blanks + 1 : 0;
				if (blanks < 2) continue;
				const empty = {
					type: "paragraph",
					children: [{ type: "text", value: "\u200b" }],
				};
				if (parent.type === "list") previous?.children?.push(empty);
				else out.push(empty);
			}
		}
		if (next) {
			preserveBlanks(next, source);
			out.push(next);
		}
		previous = next;
	}
	parent.children = out;
}

/** Reuse the active parser (including GFM, directive and wiki grammars). An
 * ordinary note takes one parse; only actual delimiter edits need a reparse. */
export function remarkNoteSource(this: Processor) {
	if (!this.parser) return;
	const parse = this.parser;
	const data = this.data() as { fromMarkdownExtensions?: Extension[] };
	data.fromMarkdownExtensions ??= [];
	data.fromMarkdownExtensions.push(closingFence);
	this.parser = (document, file) => {
		function read(source: string, top = false): NoteNode {
			const tree = parse(source, file) as NoteNode;
			const edits = /\\[[(]|\$\$/.test(source)
				? mathEdits(tree, source, (text) => parse(text, file) as NoteNode)
				: [];
			if (extraBlankLine.test(source)) preserveBlanks(tree, source);
			// Callout escape checks must use this fragment's own source and offsets.
			if (source.includes("[!")) parseObsidianCallouts(tree, source);
			const layout: Range[] = [];
			if (source.includes("<")) expandHtmlBlocks(tree, source, read, layout);
			let out = "",
				cursor = 0,
				region = 0;
			for (const edit of edits) {
				while (region < layout.length && layout[region].end <= edit.start)
					region++;
				if (
					layout[region] &&
					layout[region].start < Math.max(edit.end, edit.start + 1)
				)
					continue;
				out += source.slice(cursor, edit.start) + edit.value;
				cursor = edit.end;
				// Recovering a flow opener may free a later fence to open its own block.
				if (edit.reparseTail) break;
			}
			if (!out) return tree;
			const prepared = out + source.slice(cursor);
			// A malformed flow fence may have hidden another legacy delimiter in the
			// consumed tail. Re-read with the same grammar and freshly based offsets.
			if (prepared === source) return tree;
			if (top) file.value = prepared;
			return read(prepared, top);
		}
		return read(document, true);
	};
}
