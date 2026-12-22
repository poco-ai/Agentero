import wikiLink from "@flowershow/remark-wiki-link";
import { remarkMention } from "@platejs/markdown";
import type { Parent } from "mdast";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkDirective from "remark-directive";
import remarkEmoji from "remark-emoji";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkColumns } from "@/lib/markdown/columns";
import { remarkNoteSource } from "@/lib/markdown/deserialize";
import { remarkHighlightMark } from "@/lib/markdown/highlight";
import { remarkWhitelistHtml } from "@/lib/markdown/html";
import { remarkImageGroup } from "@/lib/markdown/image-group";
import { remarkResearchTable } from "@/lib/research-table/markdown";
import { remarkWikiLinkLiteralPaths } from "@/lib/wiki/wikilink-model";

/**
 * Full remark pipeline for Markdown. Used as the MarkdownPlugin default (so
 * serialization always sees every compiler) and as the deserialize fallback.
 */
export const MARKDOWN_REMARK_PLUGINS = [
	remarkCjkFriendly,
	remarkMath,
	remarkGfm,
	remarkHighlightMark,
	[wikiLink, { aliasDivider: "|" }],
	// After flowershow: keep vault `_` paths literal (no `\_` on save).
	remarkWikiLinkLiteralPaths,
	// biome-ignore lint/suspicious/noExplicitAny: remark-emoji's plugin type is incompatible with Plate's remark plugin type
	remarkEmoji as any,
	remarkNoteSource,
	remarkMention,
	remarkImageGroup,
	remarkDirective,
	remarkNoteTodo,
	remarkResearchTable,
	remarkColumns,
	remarkWhitelistHtml,
];

type RemarkPluginList = typeof MARKDOWN_REMARK_PLUGINS;

/** Keep expensive grammars out of notes that cannot contain their syntax. */
export function selectMarkdownRemarkPluginsForDeserialize(
	source: string,
): RemarkPluginList {
	const hasMath = source.includes("$") || /\\[[(]/.test(source);
	const hasWiki = source.includes("[[");
	const hasColon = source.includes(":");
	// `**标题：**正文` only closes with CJK-aware emphasis delimiters.
	const plugins: unknown[] = [remarkCjkFriendly];
	if (hasMath) plugins.push(remarkMath);
	plugins.push(remarkGfm);
	// `==文字==` highlight (#1168/#1170). Skipped for documents without `==`:
	// the scanner is a cheap text-node walk, but the guard keeps plain notes on
	// the same minimal pipeline.
	if (source.includes("==")) plugins.push(remarkHighlightMark);
	if (hasWiki) {
		plugins.push([wikiLink, { aliasDivider: "|" }]);
		plugins.push(remarkWikiLinkLiteralPaths);
	}
	if (hasColon) {
		// biome-ignore lint/suspicious/noExplicitAny: remark-emoji's plugin type is incompatible with Plate's remark plugin type
		plugins.push(remarkEmoji as any);
	}
	plugins.push(remarkNoteSource);
	if (source.includes("@") || /mention\\?:/.test(source))
		plugins.push(remarkMention);
	if (source.includes("!")) plugins.push(remarkImageGroup);
	if (hasColon) {
		plugins.push(remarkDirective, remarkNoteTodo);
		plugins.push(remarkResearchTable);
	}
	if (source.includes("::")) plugins.push(remarkColumns);
	plugins.push(remarkWhitelistHtml);
	return plugins as RemarkPluginList;
}

// remark-directive parses the colon and word in //TODO:why as a directive.
// Restore the literal source before Plate drops the unsupported inline node.
function remarkNoteTodo() {
	return (root: Parent, file: { value: unknown }) => {
		const source = String(file.value);
		if (!source.includes("//TODO:")) return;
		function restore(parent: Parent) {
			for (let i = 0; i < parent.children.length; i++) {
				const child = parent.children[i];
				const prev = parent.children[i - 1];
				if (
					child.type === "textDirective" &&
					prev?.type === "text" &&
					prev.value.endsWith("//TODO")
				) {
					const start = child.position?.start.offset;
					const end = child.position?.end.offset;
					if (start !== undefined && end !== undefined) {
						prev.value += source.slice(start, end);
						if (prev.position && child.position)
							prev.position.end = child.position.end;
						parent.children.splice(i--, 1);
						continue;
					}
				}
				if ("children" in child) restore(child);
			}
		}
		restore(root);
	};
}
