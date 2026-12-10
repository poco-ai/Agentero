import { MarkdownPlugin } from "@platejs/markdown";
import { createSlateEditor, createSlatePlugin, KEYS } from "platejs";
import { describe, expect, it } from "vitest";
import { MarkdownKit } from "@/components/editor/plugins/markdown-kit";
import { deserializeMarkdownBody } from "@/lib/markdown/deserialize-md";
import { HTML_BLOCK_KEY } from "@/lib/markdown/html";

const TestParagraphPlugin = createSlatePlugin({
	key: KEYS.p,
	node: { isElement: true },
});
const TestImagePlugin = createSlatePlugin({
	key: KEYS.img,
	node: { isElement: true, isVoid: true },
});
const TestHtmlBlockPlugin = createSlatePlugin({
	key: HTML_BLOCK_KEY,
	node: { isElement: true, isVoid: true },
});
function createEditor(markdown: string) {
	return createSlateEditor({
		plugins: [
			TestParagraphPlugin,
			TestImagePlugin,
			TestHtmlBlockPlugin,
			...MarkdownKit,
		],
		value: (editor) =>
			deserializeMarkdownBody(editor, markdown, { throwOnError: true }),
	});
}

function roundTrip(markdown: string) {
	return createEditor(markdown)
		.getApi(MarkdownPlugin)
		.markdown.serialize()
		.trimEnd();
}

describe("HTML in Markdown", () => {
	it("keeps a centered div verbatim", () => {
		const source = '<div align="center">Centered</div>';
		expect(createEditor(source).children).toEqual([
			{ type: HTML_BLOCK_KEY, html: source, children: [{ text: "" }] },
		]);
		expect(roundTrip(source)).toBe(source);
	});

	it("keeps center and p align verbatim", () => {
		expect(roundTrip("<center>Middle</center>")).toBe(
			"<center>Middle</center>",
		);
		expect(roundTrip('<p align="center">Middle</p>')).toBe(
			'<p align="center">Middle</p>',
		);
	});

	it("keeps an iframe verbatim", () => {
		const source =
			'<iframe src="https://example.com" width="560" height="315"></iframe>';
		expect(roundTrip(source)).toBe(source);
	});

	it("keeps multi-line html and nested markup verbatim", () => {
		const source = [
			'<div align="center">',
			'  <img src="assets/logo.png" width="200" />',
			"  <b>Title</b>",
			"</div>",
		].join("\n");
		expect(roundTrip(source)).toBe(source);
	});

	it("preserves class attributes instead of leaking the JSX spelling", () => {
		const source = '<div class="hero" align="center">Hi</div>';
		expect(roundTrip(source)).toBe(source);
	});

	it("unwraps a bare p into a real paragraph", () => {
		expect(createEditor("<p>Plain</p>").children).toEqual([
			{ type: KEYS.p, children: [{ text: "Plain" }] },
		]);
		expect(roundTrip("<p>Plain</p>")).toBe("Plain");
	});

	it("treats br as a hard line break", () => {
		const [paragraph] = createEditor("line1<br>line2").children;
		expect(paragraph.children.map((leaf) => leaf.text).join("")).toBe(
			"line1\nline2",
		);
		expect(roundTrip("line1<br>line2")).toBe("line1\\\nline2");
		expect(roundTrip("line1<br>\nline2")).toBe("line1\\\nline2");
	});

	it("leaves fenced html samples untouched", () => {
		const source =
			'```html\n<label class="field" for="email">Email</label>\n```';
		expect(roundTrip(source)).toBe(source);
	});
});

describe("mixed HTML in a note", () => {
	it.each([
		"<mark>a</mark><u>b</u><kbd>c</kbd><sub>d</sub><sup>e</sup>",
		"before <x> after",
		"<!-- a\n\nb -->",
		'<div align="center">\n\n<img src="a.png">\n\n</div>',
	])("retains %s after editing another paragraph", (source) => {
		const editor = createEditor(`${source}\n\nlast`);
		editor.tf.insertText("!", {
			at: editor.api.end([editor.children.length - 1]),
		});
		const md = editor.getApi(MarkdownPlugin).markdown.serialize().trimEnd();
		expect(md).toBe(`${source}\n\nlast!`);
		expect(roundTrip(md)).toBe(md);
	});
	it("retains nested Markdown and HTML marks after saving", () => {
		const source = "<u>**bold**</u>";
		const value = createEditor(roundTrip(source)).children;
		expect(value[0].children).toEqual([
			{ text: "bold", bold: true, underline: true },
		]);
	});
	it("leaves content after a closed or malformed layout tag editable", () => {
		expect(
			createEditor("<div>x</div>\n# next").children.map((n) => n.type),
		).toEqual(["html_block", "h1"]);
		expect(
			createEditor("<div>unclosed\n\n# next").children.map((n) => n.type),
		).toEqual(["p", "h1"]);
	});
});

it("keeps crossing tags, code and comments literal alongside supported marks", () => {
	const source =
		"a <u>one<kbd>two</u>three</kbd> then <mark>ok</mark>\n\n    <u>sample</u>\n\n<!-- note -->";
	const editor = createEditor(source);
	expect(editor.children[1].type).toBe("code_block");
	expect(editor.children[0].children).toContainEqual({
		text: "ok",
		highlight: true,
	});
	expect(
		editor.children[0].children.filter((n) => n.underline || n.kbd),
	).toHaveLength(0);
	expect(roundTrip(source)).toContain("<u>one<kbd>two</u>three</kbd>");
});

it("recognizes a complete one-line callout and self-closing layout HTML", () => {
	expect(
		createEditor('<callout variant="warning">**body**</callout>').children[0],
	).toMatchObject({
		type: "callout",
		variant: "warning",
		children: [{ type: "p", children: [{ bold: true, text: "body" }] }],
	});
	expect(createEditor('<iframe src="about:blank" />').children[0].type).toBe(
		HTML_BLOCK_KEY,
	);
});
