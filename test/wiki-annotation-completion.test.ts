// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { MarkdownPlugin } from "@platejs/markdown";
import type { Descendant, Value } from "platejs";
import { createPlateEditor, Plate } from "platejs/react";
import {
	act,
	createElement as h,
	type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MarkdownDocProvider } from "@/components/editor/context/markdown-doc-context";
import { useWikilinkEditing } from "@/components/editor/hooks/use-wikilink-editing";
import {
	type WikiCompletionController,
	WikiLinkSuggestion,
} from "@/components/editor/overlays/wiki-link-suggestion";
import { MarkdownKit } from "@/components/editor/plugins/markdown-kit";
import { WikiLinkPlugin } from "@/components/editor/plugins/wikilink-plugin";
import {
	commands,
	type WikiEmbedResponse_Serialize,
	type WikiResolveResponse_Serialize,
} from "@/lib/core/bindings";
import { deserializeMarkdownBody } from "@/lib/markdown/deserialize-md";
import { stripInlinePlaceholders } from "@/lib/markdown/serialize";
import { createRunningTraces } from "@/lib/pdf/agent-trace/io";
import { listPaperAnnotationSummaries } from "@/lib/pdf/annotation-ref";
import { annotationsStore } from "@/lib/pdf/annotations-store";
import { vaultStore } from "@/lib/vault/store";
import { readWikiEmbed, resolveWikiReference } from "@/lib/wiki";
import { findWikiCompletionTrigger } from "@/lib/wiki/completion";
import { WikiNavContext } from "@/lib/wiki/nav-context";
import {
	isWikiLinkDraftText,
	isWikiLinkNode,
	parseWikiLinkMarkdown,
	wikiLinkToMarkdown,
} from "@/lib/wiki/wikilink-model";

vi.mock("@/lib/core/tauri", () => ({ isTauri: () => true }));
vi.mock("@/components/ui/viewport-floating", () => ({
	ViewportFloating: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("react-i18next", async (original) => ({
	...(await original<object>()),
	useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/workspace/store", async (original) => ({
	...(await original<object>()),
	getTabs: () => [{ id: "body", path: `${vault}/${ownPaper}` }],
}));
vi.mock("@/lib/pdf/annotation-ref", async (original) => ({
	...(await original<object>()),
	listPaperAnnotationSummaries: vi.fn(),
}));

const vault = "/vault";
const ownPaper = "papers/vision/10_1234";
const externalPaper = "papers/external";
const own = `${ownPaper}/NOTES.md`;
const companion = `${ownPaper}/PAPER.md`;
const external = `${externalPaper}/NOTES.md`;
const pdf = `${externalPaper}/paper.pdf`;
const seriesPaper = "papers/Series #2";
const seriesNotes = `${seriesPaper}/NOTES.md`;
const seriesDraft = `${seriesPaper}/draft.md`;
const nestedDraft = `${seriesPaper}/drafts/2026/draft.md`;
const seriesChildNotes = `${seriesPaper}/a/b/NOTES.md`;
const otherNotes = `${seriesPaper}/other/NOTES.md`;
const winTarget = String.raw`..\..\external\NOTES`;
const winSeriesTarget = String.raw`..\..\other\NOTES`;
const missing = String.raw`..\..\missing\NOTES`;
const id = "ab_cd-01";
const ownLabel = "Current paper mark";
const savedLabels = new Map([
	[externalPaper, "External paper mark"],
	[seriesPaper, "Series Two mark"],
	[`${seriesPaper}/other`, "Other Series mark"],
]);
const summaries = vi.mocked(listPaperAnnotationSummaries);
const initialAnnotations = annotationsStore.getState();
const initialPaperFolders = vaultStore.getState().paperFolders;

// The normal suite stubs IPC only. An integration run can replay verbatim
// replies captured from WikiIndex for the same source and link text.
const wire: Record<
	string,
	{
		resolve: WikiResolveResponse_Serialize;
		embed?: WikiEmbedResponse_Serialize;
	}
> | null = process.env.AGENTERO_ANNOTATION_MENU_WIRE
	? JSON.parse(readFileSync(process.env.AGENTERO_ANNOTATION_MENU_WIRE, "utf8"))
	: null;

const targets = new Map([
	[`${ownPaper}/NOTES`, own],
	[String.raw`.\NOTES.md`, own],
	[winTarget, external],
	["../../external/NOTES", external],
	[`${externalPaper}/NOTES`, external],
	["paper.pdf", pdf],
	[pdf, pdf],
	["Series Two", seriesNotes],
	[winSeriesTarget, otherNotes],
	["../../other/NOTES", otherNotes],
	["./NOTES", seriesNotes],
	["../../NOTES", seriesNotes],
]);

function wireKey(source: string, text: string) {
	return `${source.slice(vault.length + 1)}:${text}`;
}

function resolve(source: string, text: string): WikiResolveResponse_Serialize {
	if (wire) {
		const row = wire[wireKey(source, text)];
		if (!row) throw new Error(`No WikiIndex resolution for ${text}`);
		return row.resolve;
	}
	const empty = text.endsWith("#@");
	const targetRaw = text.slice(0, text.lastIndexOf("@")).replace(/#$/, "");
	const sourceRel = source.slice(vault.length + 1);
	const targetPath = targetRaw ? targets.get(targetRaw) : sourceRel;
	return {
		link: {
			status: targetPath
				? empty
					? "invalidFragment"
					: "resolved"
				: targetRaw === "NOTES"
					? "ambiguous"
					: "missing",
			targetPath,
			occurrence: {
				source: sourceRel,
				targetRaw,
				fragment: {
					kind: "annotation",
					id: empty ? "" : (text.split("@").at(-1) ?? ""),
				},
				syntax: "wikilink",
				embed: false,
				line: 1,
				sourceRange: { start: 0, end: text.length + 4 },
			},
		},
	};
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.spyOn(commands, "wikiResolve").mockImplementation(
		async (_vault, source, text) => ({
			status: "ok",
			data: { ok: true, data: resolve(source, text) },
		}),
	);
	vi.spyOn(commands, "wikiEmbedRead").mockImplementation(
		async (_vault, source, text) => {
			const { link } = resolve(source, text);
			const data = wire
				? wire[wireKey(source, text)]?.embed
				: {
						link: { ...link, occurrence: { ...link.occurrence, embed: true } },
						contentKind:
							link.status === "resolved" ? ("annotation" as const) : null,
					};
			if (!data) throw new Error(`No WikiIndex embed for ${text}`);
			return { status: "ok", data: { ok: true, data } };
		},
	);
	summaries.mockReset();
	summaries.mockImplementation(async (paper) => {
		const label = savedLabels.get(paper.slice(vault.length + 1));
		return label
			? [
					{
						id,
						kind: "visual",
						page: 1,
						quote: "",
						comment: label,
						preview: label,
					},
				]
			: [];
	});
	vaultStore.setState({
		paperFolders: [ownPaper, seriesPaper].map((paper) => `${vault}/${paper}`),
	});
	annotationsStore.setState({
		visualTracesByTab: {
			body: createRunningTraces({
				paperPath: ownPaper,
				agentId: "worker",
				runtimeSessionId: "current",
				messageId: "message",
				items: [
					{
						id,
						page: 1,
						comment: ownLabel,
						rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }],
					},
				],
			}),
		},
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	annotationsStore.setState(initialAnnotations);
	vaultStore.setState({ paperFolders: initialPaperFolders });
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function createEditor(value: Value | string) {
	return createPlateEditor({
		plugins: [WikiLinkPlugin, ...MarkdownKit],
		value:
			typeof value === "string"
				? (ed) => deserializeMarkdownBody(ed, value, { throwOnError: true })
				: value,
	});
}

function linksIn(editor: ReturnType<typeof createEditor>) {
	return editor.children
		.flatMap((block) => block.children)
		.filter(isWikiLinkNode);
}

async function openMenu(input: string, stable = false, source = own) {
	const children: Descendant[] = [{ text: "" }];
	if (stable) {
		const node = parseWikiLinkMarkdown("[[previous|Previous link]]");
		if (!node) throw new Error("Expected a stable wikilink");
		children.push(node, { text: "" });
	}
	const editor = createEditor([{ type: "p", children }]);
	const path = stable ? [0, 1, 0] : [0, 0];
	const old = editor.api.string(path);
	editor.tf.insertText(stable ? `${input}]]` : input, {
		at: { anchor: { path, offset: 0 }, focus: { path, offset: old.length } },
	});
	editor.tf.select({ path, offset: input.length });
	const trigger = findWikiCompletionTrigger(
		editor.api.string(path),
		input.length,
	);
	if (!trigger) throw new Error(`Expected a wikilink trigger in ${input}`);
	const controllerRef = { current: null as WikiCompletionController | null };
	const onClose = vi.fn();
	function Menu() {
		const { finalizeWikiLinkDrafts } = useWikilinkEditing({
			editor,
			suppressNextEditorBreakRef: { current: false },
		});
		return h(
			"div",
			{
				onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) =>
					controllerRef.current?.handleKeyDown(event),
				onBlur: finalizeWikiLinkDrafts,
			},
			h(WikiLinkSuggestion, {
				draft: { ...trigger, left: 0, top: 0 },
				controllerRef,
				onClose,
				onContinue: vi.fn(),
			}),
		);
	}
	await act(async () =>
		root.render(
			h(
				Plate,
				{ editor },
				h(
					WikiNavContext.Provider,
					{
						value: {
							vaultPath: vault,
							mdFiles: [own, external],
							onWikiNavigate: vi.fn(),
						},
					},
					h(
						MarkdownDocProvider,
						{ value: { filePath: `${vault}/${source}` } },
						h(Menu),
					),
				),
			),
		),
	);
	return { editor, onClose };
}

it.each([
	{ typed: winTarget, targetPath: external, via: "mouse" },
	{ typed: winTarget, targetPath: external, via: "mouse", embed: true },
	{ typed: winTarget, targetPath: external, via: "Enter" },
	{ typed: winTarget, targetPath: external, via: "Tab", embed: true },
	{ typed: winTarget, targetPath: external, via: "Enter", stable: true },
	{ typed: winTarget, targetPath: external, via: "Tab", stable: true },
	{ typed: "../../external/NOTES", targetPath: external, via: "mouse" },
	{ typed: String.raw`.\NOTES.md`, targetPath: own, via: "mouse" },
	{
		typed: "paper.pdf",
		targetPath: pdf,
		via: "mouse",
		embed: true,
	},
	{ typed: "", targetPath: own, via: "mouse" },
	{ typed: "", targetPath: own, via: "mouse", source: companion },
	{
		typed: "Series Two",
		targetPath: seriesNotes,
		value: "Series Two",
		via: "mouse",
	},
	{
		typed: "Series Two",
		targetPath: seriesNotes,
		value: "Series Two",
		via: "mouse",
		embed: true,
	},
	{
		typed: winSeriesTarget,
		targetPath: otherNotes,
		value: "../../other/NOTES",
		via: "mouse",
		source: seriesChildNotes,
	},
	{
		typed: "",
		targetPath: seriesNotes,
		value: "",
		via: "mouse",
		source: seriesNotes,
	},
	{
		typed: "",
		targetPath: seriesNotes,
		value: "./NOTES",
		via: "mouse",
		source: seriesDraft,
	},
	{
		typed: "",
		targetPath: seriesNotes,
		value: "../../NOTES",
		via: "mouse",
		source: nestedDraft,
		embed: true,
	},
])("completes '$typed@' via $via ($embed, $stable) and reopens the selected mark", async ({
	typed,
	targetPath,
	via,
	embed = false,
	stable = false,
	source = own,
	value = typed || source !== own ? targetPath.replace(/\.md$/, "") : "",
}) => {
	const prefix = embed ? "![[" : "[[";
	const sourcePath = `${vault}/${source}`;
	const { editor, onClose } = await openMenu(
		`${prefix}${typed}@`,
		stable,
		source,
	);
	const expectedPaper = targetPath.slice(0, targetPath.lastIndexOf("/"));
	const label = savedLabels.get(expectedPaper) ?? ownLabel;
	const markdown = `${prefix}${value}@${id}|${label}]]`;
	const options = host.querySelectorAll<HTMLButtonElement>("[role=option]");
	expect(options).toHaveLength(1);
	const option = options[0];
	expect(option.textContent).toContain(label);
	expect(summaries).toHaveBeenCalledExactlyOnceWith(
		`${vault}/${expectedPaper}`,
	);
	if (typed) {
		expect(commands.wikiResolve).toHaveBeenCalledExactlyOnceWith(
			vault,
			sourcePath,
			`${typed}#@`,
			"wikilink",
		);
	} else {
		expect(commands.wikiResolve).not.toHaveBeenCalled();
	}
	const stablePath = stable ? editor.api.pathRef([0, 1]) : null;
	if (via === "mouse") {
		await act(async () => option.click());
	} else {
		const event = new KeyboardEvent("keydown", {
			key: via,
			bubbles: true,
			cancelable: true,
		});
		await act(async () => {
			option.dispatchEvent(event);
		});
		expect(event.defaultPrevented).toBe(true);
	}
	expect(onClose).toHaveBeenCalledOnce();
	if (stablePath) expect(stablePath.unref()).toEqual([0, 1]);
	if (via === "Tab" && !stable) {
		const draft = editor.children
			.flatMap((block) => block.children)
			.find(isWikiLinkDraftText);
		expect.soft(draft?.text).toBe(markdown);
		// Real blur finalization turns the Tab source draft into a stable inline.
		await act(async () => {
			option.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
		});
	}
	const expectedNode = { value, heading: `@${id}`, alias: label };
	const nodes = linksIn(editor);
	expect(nodes).toHaveLength(1);
	expect.soft(nodes[0]).toMatchObject(expectedNode);
	expect(Boolean(nodes[0].embed)).toBe(embed);
	const saved = stripInlinePlaceholders(
		editor.getApi(MarkdownPlugin).markdown.serialize(),
	);
	expect.soft(saved.trimEnd()).toBe(markdown);
	const reopened = linksIn(createEditor(saved));
	expect(reopened).toHaveLength(1);
	expect.soft(reopened[0]).toMatchObject(expectedNode);
	expect(Boolean(reopened[0].embed)).toBe(embed);
	const { value: reopenedTarget, heading } = reopened[0];
	const request = wikiLinkToMarkdown({ value: reopenedTarget, heading }).slice(
		2,
		-2,
	);
	const expectedLink = {
		status: "resolved",
		targetPath,
		occurrence: { fragment: { kind: "annotation", id } },
	};
	expect
		.soft(await resolveWikiReference(vault, sourcePath, request))
		.toMatchObject(expectedLink);
	expect(await readWikiEmbed(vault, sourcePath, request)).toMatchObject({
		link: expectedLink,
		contentKind: "annotation",
	});
});

it.each([
	{ target: missing, status: "missing" },
	{ target: "NOTES", status: "ambiguous" },
])("leaves the annotation menu empty for $status target '$target'", async ({
	target,
	status,
}) => {
	const source = `${vault}/${own}`;
	const request = `${target}#@`;
	expect(resolve(source, request).link.status).toBe(status);
	await openMenu(`[[${target}@`);
	expect(commands.wikiResolve).toHaveBeenCalledExactlyOnceWith(
		vault,
		source,
		request,
		"wikilink",
	);
	expect(host.querySelectorAll("[role=option]")).toHaveLength(0);
	expect(host.querySelector("[role=listbox]")?.textContent).toContain(
		"wikiCompletion.empty",
	);
	expect(summaries).not.toHaveBeenCalled();
});

it("reopens legacy escaped underscores and an escaped alias pipe", () => {
	const markdown = String.raw`[[papers/vision/10\_1234/NOTES@ab\_cd-01|before\|after]]`;
	const expected = {
		value: `${ownPaper}/NOTES`,
		heading: `@${id}`,
		alias: "before|after",
	};
	expect(parseWikiLinkMarkdown(markdown)).toMatchObject(expected);
	const editor = createEditor(markdown);
	expect(linksIn(editor)).toMatchObject([expected]);
	const saved = editor.getApi(MarkdownPlugin).markdown.serialize();
	expect(linksIn(createEditor(saved))).toMatchObject([expected]);
});
