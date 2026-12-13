/**
 * 中文紧贴强调符：`**标题：**正文` 必须解析为加粗，保存后源文件不变。
 */
import { createSlateEditor } from "platejs";
import { describe, expect, it } from "vitest";

import { MarkdownKit } from "@/components/editor/plugins/markdown-kit";
import { deserializeMarkdownBody } from "@/lib/markdown/deserialize-md";

function firstLeaves(source: string) {
	const editor = createSlateEditor({ plugins: MarkdownKit });
	const value = deserializeMarkdownBody(editor, source) as {
		children: Record<string, unknown>[];
	}[];
	return value[0].children;
}

describe("CJK emphasis", () => {
	it("parses bold closed by a full-width colon before CJK text", () => {
		const leaves = firstLeaves("**1. 研究设计：**本研究为回顾性研究\n");
		expect(leaves[0]).toMatchObject({ text: "1. 研究设计：", bold: true });
		expect(leaves.map((l) => l.text).join("")).not.toContain("*");
	});
});
