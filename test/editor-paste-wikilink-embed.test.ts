// @vitest-environment happy-dom
/**
 * Clipboard Markdown paste (no `application/x-slate-fragment`) is the branch a
 * copied annotation link takes: the clipboard writer only emits plain text.
 */
import { createSlatePlugin, KEYS } from "platejs";
import { createPlateEditor } from "platejs/react";
import { describe, expect, it, vi } from "vitest";
import { MarkdownKit } from "@/components/editor/plugins/markdown-kit";
import { WikiLinkPlugin } from "@/components/editor/plugins/wikilink-plugin";
import { readWikiEmbed } from "@/lib/wiki/api";
import {
	MAX_WIKI_EMBED_DEPTH,
	recoverAnnotationEmbed,
	wikiEmbedBoundary,
	wikiEmbedKey,
} from "@/lib/wiki/embed";

const mocks = vi.hoisted(() => ({ embedRead: vi.fn() }));

vi.mock("@/lib/platform/ipc", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/platform/ipc")>();
	return { ...original, callCommand: async (fn: () => unknown) => fn() };
});
vi.mock("@/generated/bindings", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("@/generated/bindings")>();
	return {
		...original,
		commands: { ...original.commands, wikiEmbedRead: mocks.embedRead },
	};
});

const TestParagraphPlugin = createSlatePlugin({
	key: KEYS.p,
	node: { isElement: true },
});

function pasteEditor() {
	const editor = createPlateEditor({
		plugins: [TestParagraphPlugin, WikiLinkPlugin, ...MarkdownKit],
		value: [{ type: KEYS.p, children: [{ text: "" }] }],
	});
	editor.tf.select({
		anchor: { path: [0, 0], offset: 0 },
		focus: { path: [0, 0], offset: 0 },
	});
	return editor;
}

/** Plain-text-only clipboard, exactly what `copyTextToClipboard` writes. */
function textClipboard(text: string): DataTransfer {
	return {
		files: [],
		getData: (type: string) => (type === "text/plain" ? text : ""),
	} as unknown as DataTransfer;
}

function inlineNodes(editor: ReturnType<typeof pasteEditor>) {
	return (editor.children[0] as { children: unknown[] }).children;
}

describe("clipboard markdown paste of annotation links", () => {
	it("turns a copied annotation embed into one embed node", () => {
		const editor = pasteEditor();
		editor.tf.insertData(textClipboard("![[papers/foo/NOTES@ab_c|批注内容]]"));
		expect(inlineNodes(editor)).toMatchObject([
			{ text: "" },
			{
				type: "wikiLink",
				value: "papers/foo/NOTES",
				heading: "@ab_c",
				alias: "批注内容",
				embed: true,
			},
			{ text: "" },
		]);
	});

	it("keeps the same-note form and an escaped alias intact", () => {
		const editor = pasteEditor();
		editor.tf.insertData(textClipboard("[[@ab_c]]"));
		expect(inlineNodes(editor)).toMatchObject([
			{ text: "" },
			{ type: "wikiLink", value: "", heading: "@ab_c", embed: false },
			{ text: "" },
		]);

		const escaped = pasteEditor();
		escaped.tf.insertData(
			textClipboard(String.raw`![[papers/foo/NOTES@ab_c|图 \[1\] 与 \\ 引用]]`),
		);
		expect(inlineNodes(escaped)).toMatchObject([
			{ text: "" },
			{
				type: "wikiLink",
				value: "papers/foo/NOTES",
				heading: "@ab_c",
				alias: String.raw`图 [1] 与 \ 引用`,
				embed: true,
			},
			{ text: "" },
		]);
	});

	it("leaves an incomplete token as ordinary text", () => {
		const editor = pasteEditor();
		editor.tf.insertData(textClipboard("![[papers/foo/NOTES@ab_c"));
		expect(JSON.stringify(inlineNodes(editor))).toContain(
			"![[papers/foo/NOTES@ab_c",
		);
		expect(JSON.stringify(inlineNodes(editor))).not.toContain('"wikiLink"');
	});
});

describe("recoverAnnotationEmbed", () => {
	const files = ["papers/foo/NOTES.md", "papers/bar/NOTES.md"];

	it("recovers a sugar token the Host reported missing", () => {
		const recovered = recoverAnnotationEmbed(
			"papers/foo/NOTES@ab_c",
			files,
			"papers/foo/NOTES.md",
		);
		expect(recovered).toMatchObject({
			contentKind: "annotation",
			link: {
				status: "resolved",
				targetPath: "papers/foo/NOTES.md",
				occurrence: { fragment: { kind: "annotation", id: "ab_c" } },
			},
		});
		if (!recovered) throw new Error("expected a recovered annotation embed");
		expect(wikiEmbedKey(recovered.link)).toBe("papers/foo/NOTES.md@ab_c");
	});

	it("resolves the same-note form to the source file", () => {
		expect(
			recoverAnnotationEmbed("@ab_c", files, "papers/foo/NOTES.md")?.link
				.targetPath,
		).toBe("papers/foo/NOTES.md");
	});

	it("falls back to a vault-relative source path when the file is unlisted", () => {
		expect(
			recoverAnnotationEmbed("@ab_c", [], "/vault/papers/foo/NOTES.md")?.link
				.targetPath,
		).toBe("papers/foo/NOTES.md");
	});

	it("returns null for a non-sugar token or an unresolvable target", () => {
		expect(
			recoverAnnotationEmbed("papers/foo/NOTES", files, "a.md"),
		).toBeNull();
		expect(recoverAnnotationEmbed("@not an id", files, "a.md")).toBeNull();
		expect(
			recoverAnnotationEmbed("papers/missing/NOTES@ab_c", files, "a.md"),
		).toBeNull();
	});
});

describe("wikiEmbedBoundary", () => {
	it("reports a cycle before the depth limit", () => {
		expect(wikiEmbedBoundary(["a.md"], "a.md")).toBe("cycle");
		expect(wikiEmbedBoundary([], "a.md")).toBe("ready");
	});

	it("stops at the nesting limit", () => {
		const ancestry = Array.from(
			{ length: MAX_WIKI_EMBED_DEPTH },
			(_, index) => `note-${index}.md`,
		);
		expect(wikiEmbedBoundary(ancestry, "next.md")).toBe("depth");
		expect(wikiEmbedBoundary(ancestry, "note-0.md")).toBe("cycle");
		expect(wikiEmbedBoundary(ancestry.slice(1), "next.md")).toBe("ready");
	});
});

describe("readWikiEmbed", () => {
	it("requires a vault before calling the Host", async () => {
		await expect(readWikiEmbed(null, "notes/a.md", "b")).rejects.toThrow(
			/Wiki index requires the Tauri desktop app/,
		);
		expect(mocks.embedRead).not.toHaveBeenCalled();
	});

	it("folds wire nulls into absent optionals", async () => {
		mocks.embedRead.mockResolvedValue({
			link: {
				occurrence: {
					source: "notes/a.md",
					targetRaw: "b",
					syntax: "wikilink",
					embed: true,
					displayText: null,
					fragment: null,
					fragmentRange: null,
					sourceRange: { start: 0, end: 0 },
					line: 1,
					context: null,
				},
				status: "resolved",
				targetPath: "notes/b.md",
				candidates: [],
			},
			contentKind: null,
			content: null,
		});
		const response = await readWikiEmbed("/vault", "notes/a.md", "b");
		expect(response.contentKind).toBeUndefined();
		expect(response.content).toBeUndefined();
		expect(response.link.occurrence.fragment).toBeUndefined();
		expect(response.link.targetPath).toBe("notes/b.md");
		expect(mocks.embedRead).toHaveBeenCalledWith("/vault", "notes/a.md", "b");
	});
});
