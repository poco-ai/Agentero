import { MarkdownPlugin } from "@platejs/markdown";
import { createSlateEditor, NodeApi } from "platejs";
import { describe, expect, it } from "vitest";
import { MarkdownKit } from "@/components/editor/plugins/markdown-kit";
import { deserializeMarkdownBody } from "@/lib/markdown/deserialize-md";

function read(source: string) {
	return deserializeMarkdownBody(
		createSlateEditor({ plugins: MarkdownKit }),
		source,
		{ throwOnError: true },
	);
}
describe("#533 note truncated at prose `<` comparison", () => {
	const ISSUE_BODY = `## Problem Definition

**目标问题**：在单个紧凑网络（<0.5B，可跑在手机 NPU 上）内统一支持 T2I 生成与指令式图像编辑，并保持可接受的延迟（$1024\\times1024$ < 1s）。

**为什么重要**：
- 服务端统一模型（FLUX、BAGEL 等）动辄 4B–12B，端侧不可部署；

**已有路线及其瓶颈**：
1. **InstructPix2Pix 式通道拼接**：破坏预训练 T2I 模型的生成先验。
2. **大模型上下文范式**：统一但需要大 backbone，端侧放不下。
`;

	function deserialize(source: string) {
		return read(source);
	}

	function allText(nodes: unknown[]): string {
		return (
			JSON.stringify(nodes)
				.match(/"text":"[^"]*"/g)
				?.join(" ") ?? ""
		);
	}

	it("keeps every block after the paragraph containing `<0.5B`", () => {
		const flat = allText(deserialize(ISSUE_BODY));
		expect(flat).toContain("<0.5B");
		expect(flat).toContain("Problem Definition");
		expect(flat).toContain("为什么重要");
		expect(flat).toContain("InstructPix2Pix");
		expect(flat).toContain("大模型上下文范式");
	});

	it("keeps the note after an unsupported prose tag", () => {
		const source = [
			"use `<input>.pdf <output>` here",
			"",
			"## Workflow",
			"",
			"As an <AI Paper Analyst>, follow <Constraints>.",
			"",
			"tail",
		].join("\n");
		const flat = allText(deserialize(source));
		expect(flat).toContain("<output>");
		expect(flat).toContain("Workflow");
		expect(flat).toContain("<AI Paper Analyst>");
		expect(flat).toContain("tail");
	});

	it("round-trips: the escaped `<` survives a serialize → deserialize cycle", () => {
		const value = deserialize("A（<0.5B）x\n\nafter");
		const serialized = createSlateEditor({ plugins: MarkdownKit, value })
			.getApi(MarkdownPlugin)
			.markdown.serialize();
		expect(allText(deserialize(serialized))).toContain("<0.5B");
	});
});

describe("note prose and TeX", () => {
	function deserializeBody(source: string) {
		const editor = createSlateEditor({ plugins: MarkdownKit });
		const value = deserializeMarkdownBody(editor, source);
		return {
			value,
			text: value.map((node) => NodeApi.string(node as never)).join("\n"),
		};
	}

	it("keeps the literal braces visible after deserialize", () => {
		const { text } = deserializeBody("前文 $x$ 后文 \\max\\{\\rho_z\\} 收尾");
		expect(text).toContain("{");
		expect(text).toContain("}");
		expect(text).not.toContain("&#123;");
	});

	it("does not truncate a note whose LaTeX braces need MDX for a table break", () => {
		// `\(...\)` is editor math (normalized to `$…$` before deserialize), so
		// `\{` inside it never reaches acorn; before the normalization it was
		// plain text whose `{` threw. Plate's recovery then cut the source at
		// `$\rho<1$` and dropped the rest.
		const source = [
			"# title",
			"",
			"| a | b |",
			"| - | - |",
			"| x<br/>y | z |",
			"",
			"* 列表一",
			"* 列表二",
			"",
			"以及 \\(\\mathcal E^{t+1}\\le\\max\\{\\rho_z,\\rho_G\\}\\,\\mathcal E^t\\)。",
			"",
			"## after",
			"",
			"后面的内容应当完整保留。",
		].join("\n");
		const { value, text } = deserializeBody(source);
		expect(text).toContain("列表二");
		expect(text).toContain("后面的内容应当完整保留。");
		expect(JSON.stringify(value)).toContain("inline_equation");
		const inline = value
			.flatMap((node) => ("children" in node ? node.children : []))
			.find(
				(child) => (child as { type?: string }).type === "inline_equation",
			) as { texExpression?: string } | undefined;
		expect(inline?.texExpression).toBe(
			"\\mathcal E^{t+1}\\le\\max\\{\\rho_z,\\rho_G\\}\\,\\mathcal E^t",
		);
	});
});

describe("#1171 note TeX delimiters survive an edit", () => {
	const roundTrip = (source: string) => {
		const parser = createSlateEditor({ plugins: MarkdownKit });
		const value = deserializeMarkdownBody(parser, source);
		return createSlateEditor({ plugins: MarkdownKit, value })
			.getApi(MarkdownPlugin)
			.markdown.serialize();
	};

	it("writes bracket and paren formulas back with their own delimiters", () => {
		const source = `行内 \\(x^2\\) 后文\n\n\\[\n\\tilde{v}_l) = g\\phi(v)\n\\]\n\n$y$ 仍是美元公式\n`;
		expect(roundTrip(source)).toBe(source);
	});

	it("keeps bracket display math inside a blockquote", () => {
		expect(roundTrip(`> \\[\n> c^2\n> \\]\n`)).toBe(`> \\[\n> c^2\n> \\]\n`);
	});

	it("leaves delimiters in code literal and never leaks its markers", () => {
		const source = "```\n\\[x\\]\n```\n\n\\[\ny\n\\]\n";
		const value = deserializeMarkdownBody(
			createSlateEditor({ plugins: MarkdownKit }),
			source,
		);
		expect(JSON.stringify(value)).not.toMatch(/[\uE000\uE001]/);
		expect(roundTrip(source)).toBe(source);
	});
});

describe("note parser compatibility", () => {
	const editor = createSlateEditor({ plugins: MarkdownKit });
	function save(source: string) {
		return editor
			.getApi(MarkdownPlugin)
			.markdown.serialize({ value: read(source) });
	}
	function equations(source: string) {
		const result: { type: string; texExpression: string }[] = [];
		function visit(n: unknown) {
			if (!n || typeof n !== "object") return;
			if ("texExpression" in n) result.push(n as (typeof result)[number]);
			if ("children" in n && Array.isArray(n.children))
				n.children.forEach(visit);
		}
		read(source).forEach(visit);
		return result.map(({ type, texExpression }) => [type, texExpression]);
	}
	it.each([
		["1. item\n\n    $$\\mathbf{x}^{<b}$$", "equation", "\\mathbf{x}^{<b}"],
		["$\\mathbf{x}\n= y^{<b}$", "inline_equation", "\\mathbf{x}\n= y^{<b}"],
		[
			"where $$\\mathbf{x}\n= y^{<b}$$",
			"inline_equation",
			"\\mathbf{x}\n= y^{<b}",
		],
		["$$a & b\\\\\nc & d$$\n\nafter", "equation", "a & b\\\\\nc & d"],
		["$$x^2 \\tag{1}$$", "equation", "x^2 \\tag{1}"],
	])("preserves formula in %s", (source, type, tex) => {
		expect(equations(source)).toEqual([[type, tex]]);
		expect(save(source)).not.toContain("&#123;");
	});
	it("keeps compact display math inside a quote and the next fenced equation", () => {
		const source = "> $$a\n> b$$\n\n$$\nc\n$$";
		expect(equations(source)).toEqual([
			["equation", "a\nb"],
			["equation", "c"],
		]);
		expect(equations(save(source))).toEqual(equations(source));
		expect(equations("$$a\nb$$\n\n$$\nc\n$$")).toEqual(equations(source));
	});

	it("repairs only a failing formula with a valid candidate, exactly once", () => {
		const broken = "$\\mathbf&#123;x&#125;^{&lt;b}$";
		expect(equations(broken)).toEqual([
			["inline_equation", "\\mathbf{x}^{<b}"],
		]);
		expect(save(save(broken))).toBe(save(broken));
		expect(equations("$\\text{\\&amp;lt;}$")[0][1]).toBe("\\text{\\&amp;lt;}");
		expect(equations("$\\noSuchCommand&#123;x&#125;$")[0][1]).toContain(
			"&#123;",
		);
		expect(save(`\`${broken}\``)).toContain(broken);
	});
	it("recovers only unmatched fences in their containing block", () => {
		const source = "> $$\n> broken\n\n# after\n\n$$\nx\n$$";
		expect(equations(source)).toEqual([["equation", "x"]]);
		expect(read(source).some((n) => n.type === "h1")).toBe(true);
		expect(equations("    $$\n    literal")).toEqual([]);
	});
	it("keeps extra paragraphs outside literals and preserves blank lines inside", () => {
		expect(read("A\n\n\n\nB\n").map((n) => NodeApi.string(n))).toEqual([
			"A",
			"",
			"",
			"B",
		]);
		const tex = "a\n\n\nb";
		expect(equations(`$$\n${tex}\n$$`)).toEqual([["equation", tex]]);
		expect(save("~~~\nA\n\n\nB\n~~~")).toContain("A\n\n\nB");
	});
	it("protects escaped wiki alias brackets and code in the active dialect", () => {
		const source = String.raw`![[papers/foo/NOTES@ab_c|图 \[1\] 与 \\ 引用]] and \(y\)`;
		expect(equations(source)).toEqual([["inline_equation", "y"]]);
		expect(save(source)).toContain(String.raw`\[1\]`);
	});
	it("reopens a serialized mention even when there is no @ sign", () => {
		expect(read(save("@alice"))[0].children).toContainEqual(
			expect.objectContaining({ type: "mention", value: "alice" }),
		);
	});
});
