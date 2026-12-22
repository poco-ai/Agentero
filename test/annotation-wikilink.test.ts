import { MarkdownPlugin } from "@platejs/markdown";
import { createSlateEditor, createSlatePlugin, KEYS } from "platejs";
import { describe, expect, it } from "vitest";

import { MarkdownKit } from "@/components/editor/plugins/markdown-kit";
import { WikiLinkPlugin } from "@/components/editor/plugins/wikilink-plugin";
import { deserializeMarkdownBody } from "@/lib/markdown/deserialize-md";
import {
	annotationWikilinkAlias,
	truncateAnnotationPreview,
} from "@/lib/pdf/annotation-ref";
import {
	extractWikilinks,
	formatWikiLinkBody,
	isValidAnnotationId,
	parseWikiFragment,
	resolveDemoWikiReference,
	resolveWikiTarget,
	splitAnnotationSugar,
} from "@/lib/wiki";
import {
	annotationWikilinkMarkdown,
	paperAbsFromWikiTarget,
	wikiTargetForPaper,
} from "@/lib/wiki/annotation-link";
import { parseWikiCompletionQuery } from "@/lib/wiki/completion";
import {
	parseWikiLinkMarkdown,
	unescapeWikiLinkText,
	wikiLinkRules,
	wikiLinkToMarkdown,
} from "@/lib/wiki/wikilink-model";

describe("annotation wikilink parse", () => {
	it("accepts sugar target@id and #@id fragment", () => {
		const links = extractWikilinks(
			"See [[NOTES@abc-123|q]] and ![[paper#@def456]].\n",
		);
		expect(links).toHaveLength(2);
		expect(links[0]).toMatchObject({
			targetRaw: "NOTES",
			fragment: { kind: "annotation", id: "abc-123" },
			alias: "q",
		});
		expect(links[1]).toMatchObject({
			targetRaw: "paper",
			embed: true,
			fragment: { kind: "annotation", id: "def456" },
		});
	});

	it("accepts same-note [[@id]] and nanoid underscore ids", () => {
		const links = extractWikilinks(
			"[[@TGDf_eZGV4]] and [[../NOTES.md@x_y-1]] and [[paper.pdf@ab_c]] and ![[papers/foo/NOTES@TGDf\\_eZGV4|alias]].\n",
		);
		expect(links).toHaveLength(4);
		expect(links[0]).toMatchObject({
			targetRaw: "",
			fragment: { kind: "annotation", id: "TGDf_eZGV4" },
		});
		expect(links[1]).toMatchObject({
			targetRaw: "../NOTES.md",
			fragment: { kind: "annotation", id: "x_y-1" },
		});
		expect(links[2]).toMatchObject({
			targetRaw: "paper.pdf",
			fragment: { kind: "annotation", id: "ab_c" },
		});
		// Escaped underscore must not collapse the token into a missing file path.
		expect(links[3]).toMatchObject({
			targetRaw: "papers/foo/NOTES",
			embed: true,
			fragment: { kind: "annotation", id: "TGDf_eZGV4" },
			alias: "alias",
		});
	});

	it("does not treat invalid sugar as annotation", () => {
		const links = extractWikilinks("[[keep@not valid]]\n");
		expect(links[0]?.targetRaw).toBe("keep@not valid");
		expect(links[0]?.fragment).toBeUndefined();
	});

	it("round-trips sugar through the editor model", () => {
		const md = "![[Attention@uuid-1|note]]";
		const node = parseWikiLinkMarkdown(md);
		expect(node).toMatchObject({
			value: "Attention",
			heading: "@uuid-1",
			alias: "note",
			embed: true,
		});
		if (!node) throw new Error("Expected an embedded wikilink node");
		expect(wikiLinkToMarkdown(node)).toBe(md);
		const sameNote = parseWikiLinkMarkdown("[[@TGDf_eZGV4]]");
		expect(sameNote).toMatchObject({
			value: "",
			heading: "@TGDf_eZGV4",
		});
		if (!sameNote) throw new Error("Expected a same-note wikilink node");
		expect(wikiLinkToMarkdown(sameNote)).toBe("[[@TGDf_eZGV4]]");
	});

	it("unescapes path underscores corrupted by mdast state.safe", () => {
		const path = "papers/10_1007_s11390-025-5140-6/NOTES";
		const escaped =
			"![[papers/10\\_1007\\_s11390-025-5140-6/NOTES@mh8SPQgbMG|Parfxxx]]";
		const node = parseWikiLinkMarkdown(escaped);
		expect(node).toMatchObject({
			value: path,
			heading: "@mh8SPQgbMG",
			alias: "Parfxxx",
			embed: true,
		});
		if (!node) throw new Error("Expected an annotation wikilink node");
		expect(wikiLinkToMarkdown(node)).toBe(`![[${path}@mh8SPQgbMG|Parfxxx]]`);
		expect(
			splitAnnotationSugar("papers/10\\_1007\\_s11390/NOTES@ab_c"),
		).toEqual({
			target: "papers/10_1007_s11390/NOTES",
			id: "ab_c",
		});
		// Stem-only "NOTES" would be ambiguous; full path must resolve uniquely.
		const files = [
			"papers/10_1007_s11390-025-5140-6/NOTES.md",
			"papers/other-paper/NOTES.md",
		];
		expect(resolveWikiTarget(path, files)).toBe(
			"papers/10_1007_s11390-025-5140-6/NOTES.md",
		);
		expect(
			resolveWikiTarget("papers/10\\_1007\\_s11390-025-5140-6/NOTES", files),
		).toBeNull();
	});

	it("keeps Windows path separators before letters while unescaping punctuation", () => {
		const target = String.raw`papers\foo\NOTES`;
		expect(splitAnnotationSugar(`${target}@ab_c`)).toEqual({
			target,
			id: "ab_c",
		});
		expect(parseWikiLinkMarkdown(`[[${target}@ab_c]]`)).toMatchObject({
			value: target,
			heading: "@ab_c",
		});
		expect(extractWikilinks(`[[${target}@ab_c]]`)[0]).toMatchObject({
			targetRaw: target,
			fragment: { kind: "annotation", id: "ab_c" },
		});
		expect(unescapeWikiLinkText(String.raw`papers\10\_1007\NOTES`)).toBe(
			String.raw`papers\10_1007\NOTES`,
		);
		// Only ASCII punctuation is escapable: `\N` and `\n` stay literal.
		expect(unescapeWikiLinkText(String.raw`\N \n \ `)).toBe(
			String.raw`\N \n \ `,
		);
		expect(unescapeWikiLinkText(String.raw`\\ \_ \|`)).toBe(String.raw`\ _ |`);
	});

	it("keeps aliased links and embeds in their original table cells on reopen", () => {
		const source =
			"| Link | Embed |\n| --- | --- |\n| [[paper\\|label]] | ![[pic.png\\|250]] |";
		const editor = createSlateEditor({
			plugins: [WikiLinkPlugin, ...MarkdownKit],
		});
		const read = (md: string) =>
			deserializeMarkdownBody(editor, md, { throwOnError: true });
		const save = (md: string) =>
			editor.getApi(MarkdownPlugin).markdown.serialize({ value: read(md) });
		const once = save(source);
		expect(once).toContain("[[paper\\|label]]");
		expect(once).toContain("![[pic.png\\|250]]");
		expect(save(once)).toBe(once);
		expect(read(once)[0].children[1]).toMatchObject({
			children: [
				{
					children: [
						{
							children: expect.arrayContaining([
								expect.objectContaining({ value: "paper", alias: "label" }),
							]),
						},
					],
				},
				{
					children: [
						{
							children: expect.arrayContaining([
								expect.objectContaining({
									value: "pic.png",
									alias: "250",
									embed: true,
								}),
							]),
						},
					],
				},
			],
		});
	});

	it("serializes annotation embeds without escaping vault path underscores", () => {
		const path = "papers/10_1007_s11390-025-5140-6/NOTES";
		const md = `![[${path}@mh8SPQgbMG|Parfxxx]]`;
		const node = parseWikiLinkMarkdown(md);
		if (!node) throw new Error("expected parsed embed");
		expect(wikiLinkRules.wikiLink.serialize(node)).toEqual({
			type: "embed",
			value: `${path}@mh8SPQgbMG`,
			data: { alias: "Parfxxx" },
		});

		const ParagraphPlugin = createSlatePlugin({
			key: KEYS.p,
			node: { isElement: true },
		});
		const editor = createSlateEditor({
			plugins: [ParagraphPlugin, WikiLinkPlugin, ...MarkdownKit],
			value: [{ type: "p", children: [node] }],
		});
		const serialized = editor.getApi(MarkdownPlugin).markdown.serialize();
		expect(serialized).not.toContain("\\_");
		expect(serialized.trimEnd()).toBe(md);

		// Re-open path: deserialize → serialize must keep literal underscores.
		const reopened = createSlateEditor({
			plugins: [ParagraphPlugin, WikiLinkPlugin, ...MarkdownKit],
			value: (ed) => ed.getApi(MarkdownPlugin).markdown.deserialize(serialized),
		});
		const again = reopened.getApi(MarkdownPlugin).markdown.serialize();
		expect(again.trimEnd()).toBe(md);
	});

	it("formats annotation bodies with preferred sugar", () => {
		expect(
			formatWikiLinkBody("paper", { kind: "annotation", id: "x1" }, "alias"),
		).toBe("paper@x1|alias");
		expect(formatWikiLinkBody("", { kind: "annotation", id: "x1" })).toBe(
			"@x1",
		);
		expect(
			annotationWikilinkMarkdown({ target: "p", id: "x", embed: true }),
		).toBe("![[p@x]]");
		expect(
			annotationWikilinkMarkdown({
				target: "papers/foo/NOTES",
				id: "TGDf_eZGV4",
				alias: "Towards Long Horizon Agent",
			}),
		).toBe("[[papers/foo/NOTES@TGDf_eZGV4|Towards Long Horizon Agent]]");
		expect(parseWikiFragment("@ab-c")).toEqual({
			kind: "annotation",
			id: "ab-c",
		});
		expect(splitAnnotationSugar("a@b")).toEqual({ target: "a", id: "b" });
		expect(splitAnnotationSugar("@TGDf_eZGV4")).toEqual({
			target: "",
			id: "TGDf_eZGV4",
		});
		expect(isValidAnnotationId("TGDf_eZGV4")).toBe(true);
		expect(isValidAnnotationId("not id")).toBe(false);
	});

	it("escapes alias brackets, backslashes and pipes at the source", () => {
		const alias = String.raw`图 [1] 与 \ 引用 | 竖线`;
		const body = formatWikiLinkBody(
			"papers/foo/NOTES",
			{ kind: "annotation", id: "ab_c" },
			alias,
		);
		expect(body).toBe(
			String.raw`papers/foo/NOTES@ab_c|图 \[1\] 与 \\ 引用 \| 竖线`,
		);
		const md = `[[${body}]]`;
		const node = parseWikiLinkMarkdown(md);
		expect(node).toMatchObject({
			value: "papers/foo/NOTES",
			heading: "@ab_c",
			alias,
		});
		if (!node) throw new Error("expected a parsed annotation wikilink");
		expect(wikiLinkToMarkdown(node)).toBe(md);
		expect(
			annotationWikilinkMarkdown({
				target: "papers/foo/NOTES",
				id: "ab_c",
				alias,
			}),
		).toBe(md);
	});

	it("tells an escaped pipe from a separator after an escaped backslash", () => {
		// `\\|` is a literal backslash then a real separator.
		expect(parseWikiLinkMarkdown(String.raw`[[Target\\|alias]]`)).toMatchObject(
			{
				value: "Target\\",
				alias: "alias",
			},
		);
		// `\|` is an escaped pipe inside the target, not a separator.
		expect(parseWikiLinkMarkdown(String.raw`[[Target\|alias]]`)).toMatchObject({
			value: "Target|alias",
			alias: null,
		});
		expect(parseWikiLinkMarkdown(String.raw`[[Target|a \| b]]`)).toMatchObject({
			value: "Target",
			alias: "a | b",
		});
	});

	it("keeps a bracketed alias through editor save and reopen", () => {
		const alias = String.raw`图 [1] 与 \ 引用`;
		const md = wikiLinkToMarkdown({
			value: "papers/foo/NOTES",
			heading: "@ab_c",
			alias,
			embed: true,
		});
		expect(md).toBe(String.raw`![[papers/foo/NOTES@ab_c|图 \[1\] 与 \\ 引用]]`);
		const node = parseWikiLinkMarkdown(md);
		if (!node) throw new Error("expected a parsed annotation embed");
		const ParagraphPlugin = createSlatePlugin({
			key: KEYS.p,
			node: { isElement: true },
		});
		const editor = createSlateEditor({
			plugins: [ParagraphPlugin, WikiLinkPlugin, ...MarkdownKit],
			value: [{ type: "p", children: [node] }],
		});
		const serialized = editor.getApi(MarkdownPlugin).markdown.serialize();
		expect(serialized.trimEnd()).toBe(md);
		const reopened = createSlateEditor({
			plugins: [ParagraphPlugin, WikiLinkPlugin, ...MarkdownKit],
			value: (ed) => ed.getApi(MarkdownPlugin).markdown.deserialize(serialized),
		});
		expect(reopened.getApi(MarkdownPlugin).markdown.serialize()).toBe(
			serialized,
		);
	});

	it("demo resolver accepts annotation fragments when the target exists", () => {
		const resolved = resolveDemoWikiReference(
			"notes/Source.md",
			"Target@abc-1",
			[{ path: "notes/Target.md", content: "# Hi\n" }],
		);
		expect(resolved.status).toBe("resolved");
		expect(resolved.fragment).toEqual({ kind: "annotation", id: "abc-1" });
		expect(resolved.targetPath).toBe("notes/Target.md");
	});

	it("derives a resolvable wiki target from paper paths (not display title)", () => {
		expect(
			wikiTargetForPaper("/v/papers/1706.03762", "papers/1706.03762"),
		).toBe("papers/1706.03762/NOTES");
		expect(
			wikiTargetForPaper(
				"/v/papers/1706.03762/NOTES.md",
				"papers/1706.03762/NOTES.md",
			),
		).toBe("papers/1706.03762/NOTES");
		expect(
			wikiTargetForPaper("/v/papers/foo/paper.pdf", "papers/foo/paper.pdf"),
		).toBe("papers/foo/paper.pdf");
	});

	it("derives the paper folder from any document inside it", () => {
		const vault = "/vault";
		const folders = ["/vault/papers/foo", "/vault/papers/writing/Ageval-1202"];
		for (const target of [
			"papers/foo/NOTES.md",
			"papers/foo/NOTES",
			"papers/foo/PAPER.md",
			"papers/foo/draft.md",
			"papers/foo/paper.pdf",
			"papers/foo/marks/ab_c.json",
		]) {
			expect(paperAbsFromWikiTarget(vault, target)).toBe("/vault/papers/foo");
		}
		// A PDF keeps its own directory: layout sidecars are read per PDF.
		expect(
			paperAbsFromWikiTarget(vault, "papers/foo/attachments/supp.pdf"),
		).toBe("/vault/papers/foo/attachments");
		// Nested notes need the authoritative folder list; the filename heuristic
		// alone would claim the innermost directory.
		expect(
			paperAbsFromWikiTarget(vault, "papers/foo/drafts/2026/draft.md", folders),
		).toBe("/vault/papers/foo");
		expect(
			paperAbsFromWikiTarget(
				vault,
				"papers/writing/Ageval-1202/draft.md",
				folders,
			),
		).toBe("/vault/papers/writing/Ageval-1202");
		expect(paperAbsFromWikiTarget(vault, "papers/foo", folders)).toBe(
			"/vault/papers/foo",
		);
		expect(paperAbsFromWikiTarget("C:\\vault", "papers\\foo\\draft.md")).toBe(
			"C:\\vault\\papers\\foo",
		);
		// A note outside any paper folder owns no marks; do not invent a paper.
		expect(paperAbsFromWikiTarget(vault, "notes/reading.md", folders)).toBe(
			"/vault/notes/reading.md",
		);
	});

	it("completion grammar treats @ as annotation mode", () => {
		expect(parseWikiCompletionQuery("@")).toEqual({
			kind: "annotation",
			target: "",
			query: "",
		});
		expect(parseWikiCompletionQuery("@TG")).toEqual({
			kind: "annotation",
			target: "",
			query: "TG",
		});
		expect(parseWikiCompletionQuery("NOTES@")).toEqual({
			kind: "annotation",
			target: "NOTES",
			query: "",
		});
		expect(parseWikiCompletionQuery("paper.pdf@ab")).toEqual({
			kind: "annotation",
			target: "paper.pdf",
			query: "ab",
		});
		expect(parseWikiCompletionQuery("#@x")).toEqual({
			kind: "annotation",
			target: "",
			query: "x",
		});
	});

	it("builds title·snippet aliases with truncation", () => {
		expect(truncateAnnotationPreview("hello world", 20)).toBe("hello world");
		expect(truncateAnnotationPreview("a".repeat(50), 10)).toBe(
			`${"a".repeat(9)}…`,
		);
		expect(
			annotationWikilinkAlias(
				"Towards Long Horizon Agent",
				"这是一段很长的批注内容需要截断显示",
				12,
			),
		).toBe(
			`Towards Long Horizon Agent·${truncateAnnotationPreview("这是一段很长的批注内容需要截断显示", 12)}`,
		);
		expect(
			annotationWikilinkMarkdown({
				target: "papers/Towards-Long-Horizon-Agent/NOTES",
				id: "TGDf_eZGV4",
				alias: annotationWikilinkAlias(
					"Towards Long Horizon Agent",
					"short note",
				),
			}),
		).toBe(
			"[[papers/Towards-Long-Horizon-Agent/NOTES@TGDf_eZGV4|Towards Long Horizon Agent·short note]]",
		);
	});
});
