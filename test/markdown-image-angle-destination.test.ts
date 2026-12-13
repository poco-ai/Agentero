import { MarkdownPlugin } from "@platejs/markdown";
import { createSlateEditor } from "platejs";
import { describe, expect, it } from "vitest";
import { MarkdownKit } from "@/components/editor/plugins/markdown-kit";
import { deserializeMarkdownBody } from "@/lib/markdown/deserialize-md";

function deserialize(source: string, options?: { throwOnError?: boolean }) {
	const editor = createSlateEditor({ plugins: MarkdownKit });
	return deserializeMarkdownBody(editor, source, options);
}

function findImageNode(value: unknown[]): Record<string, unknown> | null {
	for (const node of value) {
		if (!node || typeof node !== "object") continue;
		const n = node as Record<string, unknown>;
		if (n.type === "img" || n.type === "image") return n;
		if (Array.isArray(n.children)) {
			const found = findImageNode(n.children as unknown[]);
			if (found) return found;
		}
	}
	return null;
}

function imageUrl(source: string): string | undefined {
	const node = findImageNode(deserialize(source) as unknown[]);
	return node ? (node.url as string | undefined) : undefined;
}

describe("markdown 尖括号 destination", () => {
	it("![a](<b.png>) 解析出的 url 是 b.png", () => {
		const node = findImageNode(deserialize("![a](<b.png>)") as unknown[]);
		expect(node).not.toBeNull();
		expect(node?.url).toBe("b.png");
	});

	it("![a](<my file.png>) 仍是图片节点，url 是 my file.png", () => {
		const node = findImageNode(deserialize("![a](<my file.png>)") as unknown[]);
		expect(node).not.toBeNull();
		expect(node?.url).toBe("my file.png");
	});

	it("destination 的路径段是 HTML void 元素名时 url 也不被改坏", () => {
		// Plate 的 htmlToJsx 会把 `<source/x.png>` 当 void 标签补成
		// `<source/x.png />`，那会把 url 改成一个不存在的文件。
		expect(imageUrl("![a](<source/fig1.png>)")).toBe("source/fig1.png");
		expect(imageUrl("![a](<source/fig with space.png>)")).toBe(
			"source/fig with space.png",
		);
		// 同篇笔记混有布局 HTML 时，图片仍按 CommonMark 解析。
		expect(
			imageUrl('<div align="center">x</div>\n\n![a](<source/fig1.png>)'),
		).toBe("source/fig1.png");
	});

	it("destination 里的实体与特殊字符解回原样", () => {
		expect(imageUrl("![a](<a&b.png>)")).toBe("a&b.png");
		expect(imageUrl("![a](<{x}.png>)")).toBe("{x}.png");
		expect(imageUrl("![a](</abs/x.png>)")).toBe("/abs/x.png");
	});

	it("严格解析模式可以读取尖括号 destination", () => {
		expect(() =>
			deserialize("![a](<my file.png>)", { throwOnError: true }),
		).not.toThrow();
		expect(() =>
			deserialize("![a](<source/fig1.png>)", { throwOnError: true }),
		).not.toThrow();
	});

	it("尖括号 destination 前后普通文本都还在", () => {
		const value = deserialize("![a](<b.png>)\n\ntail") as unknown[];
		const flat = JSON.stringify(value);
		expect(flat).toContain("tail");
		expect(findImageNode(value)).not.toBeNull();
	});

	it("链接的尖括号 destination 也能解析", () => {
		const value = deserialize("[t](<my file.md>)") as unknown[];
		expect(JSON.stringify(value)).toContain("my file.md");
	});

	it("序列化再解析，url 不变", () => {
		const editor = createSlateEditor({ plugins: MarkdownKit });
		const value = deserializeMarkdownBody(editor, "![a](<my file.png>)");
		const serialized = createSlateEditor({ plugins: MarkdownKit, value })
			.getApi(MarkdownPlugin)
			.markdown.serialize();
		expect(serialized).toContain("<my file.png>");
		const reparsed = deserializeMarkdownBody(
			createSlateEditor({ plugins: MarkdownKit }),
			serialized,
		);
		expect(findImageNode(reparsed as unknown[])?.url).toBe("my file.png");
	});

	it("带 destination 的笔记里缩进代码块仍是代码块", () => {
		const value = deserialize("![a](<b.png>)\n\n    indented code\n");
		const types = (value as { type?: string }[]).map((node) => node.type);
		expect(types).toContain("code_block");
	});

	it("带 destination 的笔记里 HTML 注释不消失", () => {
		const value = deserialize("![a](<b.png>)\n\n<!-- c -->\n");
		expect(JSON.stringify(value)).toContain("<!-- c -->");
	});

	it("不合法的 resource 不会中断整篇笔记的解析", () => {
		expect(() =>
			deserialize('![a](<b.png>"t")', { throwOnError: true }),
		).not.toThrow();
		expect(() =>
			deserialize("\\[not a link](<x.png>)", { throwOnError: true }),
		).not.toThrow();
	});
});
