import type { MdRules } from "@platejs/markdown";
import type { Root } from "mdast";
import { mdxJsxToMarkdown } from "mdast-util-mdx-jsx";
import { parseFragment } from "parse5";
import type { Processor } from "unified";

export const HTML_BLOCK_KEY = "html_block";

export interface NoteNode {
	type: string;
	value?: string;
	children?: NoteNode[];
	position?: Root["position"];
	attributes?: { name: string; value: string }[];
	data?: Record<string, unknown>;
}

const layoutOpener = /^<(div|center|iframe|p|callout)(?=[\s/>])/i;

const inlineTag = /^<(\/?)(u|mark|sub|sup|kbd|br)\s*(\/?)>$/i;
const phrasing = new Set([
	"paragraph",
	"heading",
	"tableCell",
	"strong",
	"emphasis",
	"delete",
	"link",
	"linkReference",
	"mark",
]);
const flow = new Set([
	"callout",
	"root",
	"blockquote",
	"listItem",
	"footnoteDefinition",
	"containerDirective",
]);

/** Pair only properly nested bare tags within a single phrasing container.
 * Crossing or unmatched tags retain Plate's rawHtml text representation. */
function recoverInlineHtmlMarks(parent: NoteNode) {
	if (parent.type === "html" && /^<br\s*\/?>$/i.test(parent.value ?? "")) {
		parent.value = "<br />";
		return;
	}
	const children = parent.children;
	if (!children) return;
	for (const child of children) recoverInlineHtmlMarks(child);
	if (!phrasing.has(parent.type)) return;
	const stack: { name: string; index: number }[] = [];
	const pairs = new Map<number, string>();
	for (const [index, node] of children.entries()) {
		if (node.type !== "html") continue;
		const tag = inlineTag.exec(node.value ?? "");
		if (!tag) continue;
		const [, closing, name, slash] = tag;
		const key = name.toLowerCase();
		if (key === "br") continue;
		if (!closing && !slash) stack.push({ name: key, index });
		else if (closing) {
			const open = stack.pop();
			if (open?.name === key) {
				pairs.set(open.index, key);
				pairs.set(index, "/");
			} else stack.length = 0;
		}
	}
	if (!pairs.size) return;
	const output: NoteNode[] = [];
	const containers = [output];
	for (const [index, node] of children.entries()) {
		const name = pairs.get(index);
		if (name === "/") containers.pop();
		else if (name) {
			const marked: NoteNode[] = [];
			containers[containers.length - 1].push({ type: name, children: marked });
			containers.push(marked);
		} else containers[containers.length - 1].push(node);
	}
	parent.children = output;
}

function outerElement(raw: string) {
	const first = parseFragment(raw, { sourceCodeLocationInfo: true })
		.childNodes[0];
	if (!first || !("tagName" in first) || !first.sourceCodeLocation?.startTag)
		return;
	const { startTag, endTag } = first.sourceCodeLocation;
	if (!endTag && !raw.slice(0, startTag.endOffset).endsWith("/>")) return;
	return {
		name: first.tagName,
		attrs: first.attrs,
		openEnd: startTag.endOffset,
		endStart: endTag?.startOffset ?? startTag.endOffset,
		end: endTag?.endOffset ?? startTag.endOffset,
	};
}

/** CommonMark type-6/7 HTML can stop at a blank line, or include prose after
 * the closing tag. Only consume the balanced element in the same container. */
export function expandHtmlBlocks(
	parent: NoteNode,
	source: string,
	parse: (text: string) => NoteNode,
	layout: { start: number; end: number }[],
) {
	if (!parent.children) return;
	const siblings = parent.children;
	const result: NoteNode[] = [];
	for (let i = 0; i < siblings.length; i++) {
		let node = siblings[i];
		// A same-line custom element (notably a legacy callout) is phrasing HTML.
		const first = node.children?.[0],
			lastChild = node.children?.at(-1);
		if (
			flow.has(parent.type) &&
			node.type === "paragraph" &&
			first?.type === "html" &&
			layoutOpener.test(first.value ?? "") &&
			lastChild?.type === "html" &&
			node.position
		) {
			const raw = source.slice(
				node.position.start.offset,
				node.position.end.offset,
			);
			const element = outerElement(raw);
			if (element?.end === raw.length)
				node = { type: "html", value: raw, position: node.position };
		}
		const tag =
			node.type === "html" && layoutOpener.exec(node.value ?? "")?.[1];
		const start = node.position?.start.offset;
		if (
			!tag ||
			!node.position ||
			start === undefined ||
			!flow.has(parent.type)
		) {
			expandHtmlBlocks(node, source, parse, layout);
			result.push(node);
			continue;
		}
		const name = tag.toLowerCase();
		const closing = new RegExp(`</${name}\\s*>`, "i");
		let last = i,
			raw = node.value ?? "";
		let element =
			closing.test(raw) || raw.trimEnd().endsWith("/>")
				? outerElement(raw)
				: undefined;
		// Each additional candidate must end at an HTML sibling, never at a tag in code.
		if (!element) {
			const prefix = source
				.slice(source.lastIndexOf("\n", start - 1) + 1, start)
				.replace(/(?:[-+*]|\d+[.)])([ \t]+)$/, (marker) =>
					" ".repeat(marker.length),
				);
			for (let j = i + 1; j < siblings.length; j++) {
				const next = siblings[j];
				if (
					next.type !== "html" ||
					!closing.test(next.value ?? "") ||
					!next.position
				)
					continue;
				raw = source.slice(start, next.position.end.offset);
				// Outer list and quote prefixes will be supplied by the Markdown writer.
				if (prefix && /^[ >\t]+$/.test(prefix))
					raw = raw
						.split("\n")
						.map((line, k) =>
							k && line.startsWith(prefix)
								? line.slice(prefix.length)
								: k && line.trimEnd() === prefix.trimEnd()
									? ""
									: line,
						)
						.join("\n");
				element = outerElement(raw);
				if (element) {
					last = j;
					break;
				}
			}
		}
		if (!element || element.name !== name) {
			result.push(node);
			continue;
		}
		const end = siblings[last].position?.end ?? node.position.end;
		const position = { start: node.position.start, end };
		if (end.offset !== undefined) layout.push({ start, end: end.offset });
		const inner = raw.slice(element.openEnd, element.endStart);
		if (
			name === "callout" ||
			(name === "p" && !element.attrs.some((a) => a.name === "align"))
		) {
			const body = parse(
				inner.replace(/^([ \t]*\r?\n){1,2}|(\r?\n[ \t]*){1,2}$/g, ""),
			);
			if (name === "callout")
				result.push({
					type: "callout",
					attributes: element.attrs,
					children: body.children,
					position,
				});
			else result.push(...(body.children ?? []));
		} else
			result.push({
				type: HTML_BLOCK_KEY,
				value: raw.slice(0, element.end),
				position,
			});
		const tail = raw.slice(element.end);
		if (tail.trim()) result.push(...(parse(tail).children ?? []));
		i = last;
	}
	parent.children = result;
}

/** The five Plate mark rules and legacy attribute callouts emit JSX-shaped
 * output nodes. Register just their writer handlers; no MDX input grammar. */
export function remarkWhitelistHtml(this: Processor) {
	const data = this.data();
	data.toMarkdownExtensions ??= [];
	data.toMarkdownExtensions.push({ handlers: mdxJsxToMarkdown().handlers });
	return (tree: NoteNode) => recoverInlineHtmlMarks(tree);
}

export const htmlRules = {
	[HTML_BLOCK_KEY]: {
		deserialize: (node: NoteNode) => ({
			type: HTML_BLOCK_KEY,
			html: node.value ?? "",
			children: [{ text: "" }],
		}),
		serialize: (node: { html?: string }) => ({
			type: "html",
			value: node.html ?? "",
		}),
	},
} as unknown as MdRules;
