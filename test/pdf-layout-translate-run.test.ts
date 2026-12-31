import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyLayoutTranslateSidecar,
	LAYOUT_TRANSLATE_BATCH_CHARS,
	LAYOUT_TRANSLATE_STREAM_BATCH_CHARS,
	type LayoutTranslateItem,
	type LayoutTranslateSidecar,
	runLayoutRegionTranslate,
} from "@/lib/pdf/layout/layout-translate";
import {
	isLayoutTranslateItemPainted,
	LAYOUT_TRANSLATE_MAX_CHARS,
	runLayoutRegionTranslate as runPublicLayoutTranslate,
	splitLongLayoutTranslateSource,
} from "@/lib/pdf/layout/layout-translate-reliable";
import { paragraphFromCharacters } from "@/lib/pdf/reflow/extract";
import { validReflowTranslation } from "@/lib/pdf/reflow/types";

const runTranslate = vi.fn<(...args: unknown[]) => Promise<string>>();
const settingsState = vi.hoisted(() => ({
	provider: "tencenttransmart",
}));

vi.mock("@/lib/translate", () => ({
	runTranslate: (...args: unknown[]) => runTranslate(...args),
}));

vi.mock("@/lib/settings", () => ({
	loadSettings: () => ({
		translate: {
			provider: settingsState.provider,
			targetLang: "zh-CN",
			sourceLang: "auto",
			providerConfigs: {},
			autoTranslateSelection: false,
			agentId: "",
			modelId: "",
		},
	}),
}));

function item(
	id: string,
	source: string,
	pageIndex: number,
	kind: LayoutTranslateItem["kind"] = "text",
): LayoutTranslateItem {
	return {
		id,
		pageIndex,
		bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 },
		kind,
		readingOrder: 0,
		source,
		status: "pending",
	};
}

describe("runLayoutRegionTranslate paragraph chains", () => {
	beforeEach(() => {
		settingsState.provider = "tencenttransmart";
		runTranslate.mockReset();
	});

	it("keeps separate reflow sentence pairs with formulas and styles spanning sentences", async () => {
		const reflow = paragraphFromCharacters(
			"p",
			0,
			{ x: 0, y: 0, w: 100, h: 40 },
			[],
			[],
			false,
		);
		reflow.source = "Use x here. Bold follows. Last sentence.";
		reflow.protectedText =
			"Use ⟪F0⟫ here. ⟪S0⟫Bold follows. Last sentence.⟪/S0⟫";
		reflow.formulas = [
			{
				id: "0",
				text: "x",
				box: { x: 0, y: 0, w: 5, h: 5 },
				characterIndexes: [4],
				baselineOffset: 0,
			},
		];
		reflow.styles = { "0": { ...reflow.style, bold: true } };
		runTranslate.mockResolvedValueOnce(
			"[[1]] 使用 ⟦0⟧。\n[[2]] ⟦0⟧接着是粗体。\n[[3]] 末句。⟦0⟧",
		);
		const [translated] = await runLayoutRegionTranslate({
			items: [
				{ ...item("p", reflow.protectedText, 0), raw: reflow.source, reflow },
			],
			onUpdate: () => {},
		});
		expect(translated.status).toBe("done");
		expect(
			translated.sentences?.map(({ quote, translated }) => [quote, translated]),
		).toEqual([
			["Use x here.", "使用 ⟪F0⟫。"],
			["Bold follows.", "⟪S0⟫接着是粗体。"],
			["Last sentence.", "末句。⟪/S0⟫"],
		]);
		expect(validReflowTranslation(reflow, translated.translated ?? "")).toBe(
			true,
		);

		const sidecar: LayoutTranslateSidecar = {
			schemaVersion: 2,
			source: {
				mode: "pdf-layout-translate",
				generatedAt: "",
				providerId: "tencenttransmart",
				sourceLang: "en",
				targetLang: "zh-CN",
				serviceKey: "",
			},
			items: [
				{
					...translated,
					translated: translated.translated ?? "",
					sentences: [
						{
							quote: reflow.source,
							source: reflow.protectedText,
							translated: translated.translated ?? "",
						},
					],
				},
			],
		};
		expect(
			applyLayoutTranslateSidecar([translated], sidecar, {
				requireReflowSentencePairs: true,
			})[0],
		).toMatchObject({
			status: "pending",
			translated: undefined,
			sentences: undefined,
		});
		sidecar.items[0].sentences = translated.sentences;
		expect(
			applyLayoutTranslateSidecar([translated], sidecar, {
				requireReflowSentencePairs: true,
			})[0],
		).toMatchObject({ status: "done", sentences: translated.sentences });
	});

	it("translates printed LaTeX containing a reflow formula token", async () => {
		const reflow = paragraphFromCharacters(
			"p",
			42,
			{ x: 0, y: 0, w: 100, h: 40 },
			[],
			[],
			false,
		);
		reflow.source = "Therefore, $5-x>0$.";
		reflow.protectedText = "Therefore, $5-x⟪F0⟫$.";
		reflow.formulas = [
			{
				id: "0",
				text: ">0",
				box: { x: 0, y: 0, w: 5, h: 5 },
				characterIndexes: [],
				baselineOffset: 0,
			},
		];
		runTranslate.mockResolvedValueOnce("因此，⟦0⟧。");
		const [translated] = await runLayoutRegionTranslate({
			items: [
				{ ...item("p", reflow.protectedText, 42), raw: reflow.source, reflow },
			],
			onUpdate: () => {},
		});
		expect(translated.status).toBe("done");
		expect(translated.translated).toBe("因此，$5-x⟪F0⟫$。");
		expect(translated.sentences).toHaveLength(1);
		expect(validReflowTranslation(reflow, translated.translated ?? "")).toBe(
			true,
		);
		expect(runTranslate).toHaveBeenCalledTimes(1);
	});

	it("publishes valid batch results before a different paragraph finishes retrying", async () => {
		let finishRetry!: (text: string) => void;
		runTranslate.mockResolvedValueOnce("[[1]] 参见网址。\n\n[[2]] 第二段。");
		runTranslate.mockImplementationOnce(
			() =>
				new Promise<string>((resolve) => {
					finishRetry = resolve;
				}),
		);
		const updates: LayoutTranslateItem[][] = [];
		const run = runLayoutRegionTranslate({
			items: [
				item("retry", "See https://example.com/x for details.", 0),
				item("ready", "Second standalone paragraph.", 0),
			],
			onUpdate: (items) => updates.push(items),
		});
		await vi.waitFor(() => expect(finishRetry).toBeTypeOf("function"));
		expect(
			updates.some(
				(items) => items[1].status === "done" && items[0].status === "running",
			),
		).toBe(true);
		finishRetry("参见 ⟦0⟧ 获取细节。");
		expect((await run).map((item) => item.status)).toEqual(["done", "done"]);
	});

	it("preserves raw quotes and source styles through the public long-block path", async () => {
		const raw = `A repre- sentation ${"with detail ".repeat(600)}ends here.`;
		const source = raw.replace("repre- sentation", "representation");
		runTranslate.mockImplementation(async (task) =>
			(task as { text: string }).text.trim(),
		);
		const sourceStyle = { fontSize: 0.0125, bold: false, italic: false };
		const out = await runPublicLayoutTranslate({
			items: [{ ...item("long", source, 0), raw, sourceStyle }],
			onUpdate: () => {},
		});
		expect(out).toHaveLength(1);
		expect(out[0]?.id).toBe("long");
		expect(out[0]?.kind).toBe("text");
		expect(out[0]?.sourceStyle).toEqual(sourceStyle);
		expect(out[0]?.sentences?.[0]?.quote).toBe(raw);
		expect(out[0]?.translated).toContain("ends here.");
	});

	it("leaves a prompt echo untranslated instead of storing it", async () => {
		runTranslate.mockResolvedValue(
			"噪声功率可估计为 【约束要求】 只输出译文，不要有任何额外说明。",
		);
		const [out] = await runLayoutRegionTranslate({
			items: [item("a", "We can estimate the noise power as", 0)],
			onUpdate: () => {},
		});
		expect(out).toMatchObject({
			status: "error",
			translated: undefined,
			sentences: undefined,
		});
		expect(out?.error).toContain("translate.index_prompt_echo");
		expect(runTranslate).toHaveBeenCalledTimes(1);
	});

	it("translates each paragraph when a numbered reply echoes the prompt", async () => {
		runTranslate
			.mockResolvedValueOnce("[[1]] 甲\n\n【约束要求】\n只输出译文")
			.mockResolvedValueOnce("第一段。")
			.mockResolvedValueOnce("第二段。");
		const out = await runLayoutRegionTranslate({
			items: [
				item("a", "First standalone paragraph.", 0),
				item("b", "Second standalone paragraph.", 0),
			],
			onUpdate: () => {},
		});
		expect(runTranslate).toHaveBeenCalledTimes(3);
		expect(out.map((entry) => entry.status)).toEqual(["done", "done"]);
		expect(out.map((entry) => entry.translated)).toEqual([
			"第一段。",
			"第二段。",
		]);
	});

	it("does not repeat a prompt-echo failure on the public retry path", async () => {
		runTranslate.mockResolvedValue("【源文】\nWe can estimate\n\n只输出译文");
		const [out] = await runPublicLayoutTranslate({
			items: [item("a", "We can estimate the noise power as", 0)],
			onUpdate: () => {},
		});
		expect(runTranslate).toHaveBeenCalledTimes(1);
		expect(out).toMatchObject({ status: "error", translated: undefined });
	});

	it("sends a cross-page paragraph as one request and splits the result back", async () => {
		runTranslate.mockResolvedValue("智能体查询环境。随后它更新自己的策略。");
		const items = [
			item("a", "the agent queries the", 0),
			item("b", "environment and then updates its policy.", 1),
		];

		const out = await runLayoutRegionTranslate({ items, onUpdate: () => {} });

		expect(runTranslate).toHaveBeenCalledTimes(1);
		expect(runTranslate.mock.calls[0]?.[0]).toMatchObject({
			text: "the agent queries the environment and then updates its policy.",
		});
		expect(out.map((it) => it.status)).toEqual(["done", "done"]);
		expect(out[0]?.translated).toBe("智能体查询环境。");
		expect(out[1]?.translated).toBe("随后它更新自己的策略。");
		const quote =
			"the agent queries the environment and then updates its policy.";
		expect(out[0]?.sentences?.[0]).toMatchObject({
			quote,
			translated: "智能体查询环境。随后它更新自己的策略。",
			display: "智能体查询环境。",
		});
		expect(out[1]?.sentences?.[0]).toMatchObject({
			quote,
			display: "随后它更新自己的策略。",
		});
	});

	it("skips chains already cached and keeps independent paragraphs separate", async () => {
		runTranslate.mockResolvedValue("[[1]] 第一段。\n\n[[2]] 第二段。");
		const items = [
			{
				...item("cached", "Already translated.", 0),
				status: "done" as const,
				translated: "已翻译。",
			},
			item("a", "First standalone paragraph.", 0),
			item("b", "Second standalone paragraph.", 0),
		];

		const out = await runLayoutRegionTranslate({ items, onUpdate: () => {} });

		expect(runTranslate).toHaveBeenCalledTimes(1);
		const payload = runTranslate.mock.calls[0]?.[0] as { text: string };
		expect(payload.text).toContain("[[1]] First standalone paragraph.");
		expect(payload.text).toContain("[[2]] Second standalone paragraph.");
		expect(payload.text).not.toContain("Already translated.");
		expect(out.map((it) => it.translated)).toEqual([
			"已翻译。",
			"第一段。",
			"第二段。",
		]);
	});

	it("does not add a request when every block is already translated", async () => {
		const items = [
			{
				...item("a", "First standalone paragraph.", 0),
				status: "done" as const,
				translated: "第一段。",
			},
			{
				...item("b", "Second standalone paragraph.", 0),
				status: "done" as const,
				translated: "第二段。",
			},
		];

		const out = await runLayoutRegionTranslate({ items, onUpdate: () => {} });

		expect(runTranslate).not.toHaveBeenCalled();
		expect(out.map((it) => it.translated)).toEqual(["第一段。", "第二段。"]);
	});

	it("retries with protection intact when the engine drops a placeholder", async () => {
		runTranslate
			.mockResolvedValueOnce("参见 网址 获取细节。")
			.mockResolvedValueOnce("参见 ⟦0⟧ 获取细节。");
		const items = [item("a", "See https://example.com/x for details.", 0)];

		const out = await runLayoutRegionTranslate({ items, onUpdate: () => {} });

		expect(runTranslate).toHaveBeenCalledTimes(2);
		expect(runTranslate.mock.calls[1]?.[0]).toMatchObject({
			text: "See ⟦0⟧ for details.",
		});
		expect(out[0]?.translated).toBe("参见 https://example.com/x 获取细节。");
		expect(out[0]?.sentences?.[0]?.quote).toBe(
			"See https://example.com/x for details.",
		);
	});

	it("does not publish a translation with damaged formulas after retry", async () => {
		runTranslate.mockResolvedValue("公式 ⟦0⟧ ⟦0⟧");
		const out = await runLayoutRegionTranslate({
			items: [item("math", "Use $x^2$ now.", 0)],
			onUpdate: () => {},
		});
		expect(runTranslate).toHaveBeenCalledTimes(2);
		expect(out[0]?.status).toBe("error");
		expect(out[0]?.translated).toBeUndefined();
	});

	it("sends all of a long sentence within the transport budget and retains its anchor", async () => {
		const source = `${"longword ".repeat(1100)}END.`;
		runTranslate.mockImplementation(async (task) =>
			(task as { text: string }).text.trim(),
		);
		const out = await runLayoutRegionTranslate({
			items: [item("long", source, 0)],
			onUpdate: () => {},
		});
		expect(runTranslate.mock.calls.length).toBeGreaterThan(1);
		for (const call of runTranslate.mock.calls) {
			expect((call[0] as { text: string }).text.length).toBeLessThanOrEqual(
				LAYOUT_TRANSLATE_BATCH_CHARS,
			);
			expect(call[1]).toBeUndefined();
		}
		expect(out[0]?.translated).toContain("END.");
		expect(out[0]?.sentences?.[0]?.quote).toBe(source);
		expect(out[0]?.status).toBe("done");
	});

	it.each(["openaiCompatible", "indextranslate", "indextranslate2b"])(
		"streams %s batches under the smaller cap",
		async (provider) => {
			settingsState.provider = provider;
			const source = `${"longword ".repeat(800)}END.`;
			runTranslate.mockImplementation(async (task) =>
				(task as { text: string }).text.trim(),
			);
			const out = await runLayoutRegionTranslate({
				items: [item("long", source, 0)],
				onUpdate: () => {},
			});
			expect(runTranslate.mock.calls.length).toBeGreaterThan(1);
			for (const call of runTranslate.mock.calls) {
				expect((call[0] as { text: string }).text.length).toBeLessThanOrEqual(
					LAYOUT_TRANSLATE_STREAM_BATCH_CHARS,
				);
				expect(call[1]).toEqual(
					expect.objectContaining({ onDelta: expect.any(Function) }),
				);
			}
			expect(out[0]?.status).toBe("done");
			expect(out[0]?.translated).toContain("END.");
		},
	);

	it("numbers each sentence and stores the pair on the block", async () => {
		runTranslate.mockResolvedValue("[[1]] 第一句。\n\n[[2]] 第二句。");
		const items = [item("a", "First sentence. Second sentence.", 0)];

		const out = await runLayoutRegionTranslate({ items, onUpdate: () => {} });

		const payload = runTranslate.mock.calls[0]?.[0] as { text: string };
		expect(payload.text).toContain("[[1]] First sentence.");
		expect(payload.text).toContain("[[2]] Second sentence.");
		expect(out[0]?.status).toBe("done");
		expect(out[0]?.translated).toBe("第一句。第二句。");
		expect(out[0]?.sentences).toEqual([
			{
				quote: "First sentence.",
				source: "First sentence.",
				translated: "第一句。",
			},
			{
				quote: "Second sentence.",
				source: "Second sentence.",
				translated: "第二句。",
			},
		]);
	});

	it("retries each sentence when markers are merged and skips pairs if one fails", async () => {
		runTranslate
			.mockResolvedValueOnce("第一句第二句。")
			.mockResolvedValueOnce("第一句。")
			.mockRejectedValueOnce(new Error("nope"));
		const items = [item("a", "First sentence. Second sentence.", 0)];

		const out = await runLayoutRegionTranslate({ items, onUpdate: () => {} });

		expect(runTranslate).toHaveBeenCalledTimes(3);
		expect(out[0]?.status).toBe("error");
		expect(out[0]?.sentences).toBeUndefined();
		expect(out[0]?.translated).toBeUndefined();
	});

	it("stops issuing requests once the provider is unreachable", async () => {
		runTranslate.mockRejectedValue(
			new Error(
				"Tencent Transmart request failed: error sending request for url (https://transmart.qq.com/api/imt)",
			),
		);
		const body = "Sentence ".repeat(300);
		const items = Array.from({ length: 6 }, (_, index) =>
			item(`dead-${index}`, `${index} ${body}`, 0),
		);

		const out = await runPublicLayoutTranslate({
			items,
			onUpdate: () => {},
		});

		// Three transport failures mark the endpoint dead; the remaining batches
		// fail without a request and no retry round replays them.
		expect(runTranslate.mock.calls.length).toBeGreaterThanOrEqual(3);
		expect(runTranslate.mock.calls.length).toBeLessThan(8);
		expect(out.every((translated) => translated.status === "error")).toBe(true);
		expect(
			out.every((translated) =>
				translated.error?.includes("error sending request"),
			),
		).toBe(true);
	});

	it("translates TOC entries by title only without sending dot leaders or page numbers to MT", async () => {
		const tocText = [
			"1 Introduction. . . . . . . . . . 1",
			"1.1 Importance of Nonlinear Optics . . . . . . 1",
			"1.1.3 Nonlinear Optics Is a Basis of Photonic Technology . . . . 3",
			"References . . . . . . . . 21",
		].join(" ");
		runTranslate.mockResolvedValueOnce(
			[
				"[[1]] 引言。",
				"[[2]] 非线性光学的重要性。",
				"[[3]] 非线性光学是光子技术的基础。",
				"[[4]] 参考文献。",
			].join("\n\n"),
		);
		const [out] = await runLayoutRegionTranslate({
			items: [item("toc", tocText, 7)],
			onUpdate: () => {},
		});
		expect(runTranslate).toHaveBeenCalledTimes(1);
		const sent = (runTranslate.mock.calls[0]?.[0] as { text?: string })?.text;
		expect(sent).toBe(
			[
				"[[1]] Introduction",
				"[[2]] Importance of Nonlinear Optics",
				"[[3]] Nonlinear Optics Is a Basis of Photonic Technology",
				"[[4]] References",
			].join("\n\n"),
		);
		expect(sent).not.toContain(". .");
		expect(out?.status).toBe("done");
		expect(out?.translated).toBe(
			[
				"1 引言 ... 1",
				"1.1 非线性光学的重要性 ... 1",
				"1.1.3 非线性光学是光子技术的基础 ... 3",
				"参考文献 ... 21",
			].join("\n"),
		);
		expect(out?.sentences).toHaveLength(4);
	});

	it("preserves reflow style and formula tags inside TOC titles", async () => {
		const reflow = paragraphFromCharacters(
			"toc",
			7,
			{ x: 0, y: 0, w: 300, h: 60 },
			[],
			[],
			false,
		);
		reflow.source =
			"1 Introduction . . . . . . 1 1.1 Nonlinear x Optics . . . . . . 2";
		reflow.protectedText =
			"⟪S0⟫1 Introduction⟪/S0⟫ . . . . . . 1 1.1 Nonlinear ⟪F0⟫ Optics . . . . . . 2";
		reflow.styles = { "0": { ...reflow.style, bold: true } };
		reflow.formulas = [
			{
				id: "0",
				text: "x",
				box: { x: 0, y: 0, w: 5, h: 5 },
				characterIndexes: [],
				baselineOffset: 0,
			},
		];
		runTranslate.mockResolvedValueOnce("[[1]] 引言。\n\n[[2]] 非线性 ⟦0⟧ 光学");
		const [out] = await runLayoutRegionTranslate({
			items: [
				{
					...item("toc", reflow.protectedText, 7),
					raw: reflow.source,
					reflow,
				},
			],
			onUpdate: () => {},
		});
		expect(runTranslate).toHaveBeenCalledTimes(1);
		expect((runTranslate.mock.calls[0]?.[0] as { text?: string })?.text).toBe(
			"[[1]] Introduction\n\n[[2]] Nonlinear ⟦0⟧ Optics",
		);
		expect(out?.status).toBe("done");
		expect(out?.translated).toBe(
			"⟪S0⟫1 引言⟪/S0⟫ ... 1\n1.1 非线性 ⟪F0⟫ 光学 ... 2",
		);
		expect(validReflowTranslation(reflow, out?.translated ?? "")).toBe(true);
	});

	it("passes pure punctuation or dot fragments through locally without calling MT", async () => {
		const [dot, leader] = await runLayoutRegionTranslate({
			items: [item("dot", ".", 0), item("leader", ". . . . .", 0)],
			onUpdate: () => {},
		});
		expect(runTranslate).not.toHaveBeenCalled();
		expect(dot).toMatchObject({ status: "done", translated: "." });
		expect(leader).toMatchObject({ status: "done", translated: ". . . . ." });
	});

	it("invalidates stale cross-page reflow caches and preserves fresh merged caches", () => {
		const p0 = paragraphFromCharacters(
			"mineru-4-4",
			4,
			{ x: 0, y: 0, w: 300, h: 120 },
			[],
			[],
			false,
		);
		p0.source = "First sentence. Nonlinear optical communications (optical";
		p0.protectedText = p0.source;
		const p1 = paragraphFromCharacters(
			"mineru-5-0",
			5,
			{ x: 0, y: 0, w: 300, h: 120 },
			[],
			[],
			false,
		);
		p1.source = "soliton communication, etc.); complete here.";
		p1.protectedText = p1.source;
		const untouched = {
			...item("p0", "Standalone sentence.", 0),
			raw: "Standalone sentence.",
		};
		const i0 = {
			...item("mineru-4-4", p0.protectedText, 4),
			raw: p0.source,
			reflow: p0,
		};
		const i1 = {
			...item("mineru-5-0", p1.protectedText, 5),
			raw: p1.source,
			reflow: p1,
		};
		const staleSidecar: LayoutTranslateSidecar = {
			schemaVersion: 2,
			source: {
				mode: "pdf-layout-translate",
				generatedAt: "",
				providerId: "tencenttransmart",
				sourceLang: "auto",
				targetLang: "zh-CN",
				serviceKey: "",
			},
			items: [
				{
					...untouched,
					translated: "独立句子。",
					sentences: [
						{
							quote: untouched.source,
							source: untouched.source,
							translated: "独立句子。",
						},
					],
				},
				{
					...i0,
					translated: "第一句。非线性光通信",
					sentences: [
						{
							quote: "First sentence.",
							source: "First sentence.",
							translated: "第一句。",
						},
						{
							quote: "Nonlinear optical communications (optical",
							source: "Nonlinear optical communications (optical",
							translated: "非线性光通信",
						},
					],
				},
				{
					...i1,
					translated: "孤子通信等）；完成。",
					sentences: [
						{
							quote: "soliton communication, etc.); complete here.",
							source: "soliton communication, etc.); complete here.",
							translated: "孤子通信等）；完成。",
						},
					],
				},
			],
		};
		const afterStale = applyLayoutTranslateSidecar(
			[untouched, i0, i1],
			staleSidecar,
			{
				requireReflowSentencePairs: true,
			},
		);
		expect(afterStale.map((x) => x.status)).toEqual([
			"done",
			"pending",
			"pending",
		]);

		const joinedQuote =
			"Nonlinear optical communications (optical soliton communication, etc.); complete here.";
		const firstCached = staleSidecar.items[0];
		if (!firstCached) throw new Error("expected first cached item");
		const freshSidecar: LayoutTranslateSidecar = {
			...staleSidecar,
			items: [
				firstCached,
				{
					...i0,
					translated: "第一句。非线性光通信（光孤子通信",
					sentences: [
						{
							quote: "First sentence.",
							source: "First sentence.",
							translated: "第一句。",
						},
						{
							quote: joinedQuote,
							source: "Nonlinear optical communications (optical",
							translated: "非线性光通信（光孤子通信等）；完成。",
							display: "非线性光通信（光孤子通信",
						},
					],
				},
				{
					...i1,
					translated: "等）；完成。",
					sentences: [
						{
							quote: joinedQuote,
							source: "soliton communication, etc.); complete here.",
							translated: "非线性光通信（光孤子通信等）；完成。",
							display: "等）；完成。",
						},
					],
				},
			],
		};
		expect(
			applyLayoutTranslateSidecar([untouched, i0, i1], freshSidecar, {
				requireReflowSentencePairs: true,
			}).map((x) => x.status),
		).toEqual(["done", "done", "done"]);
		// Single-page hydrate with contextItems also keeps fresh merged cache and invalidates stale one.
		expect(
			applyLayoutTranslateSidecar([i0], freshSidecar, {
				requireReflowSentencePairs: true,
				contextItems: [item("mineru-5-0", p1.protectedText, 5)],
			})[0]?.status,
		).toBe("done");
		expect(
			applyLayoutTranslateSidecar([i0], staleSidecar, {
				requireReflowSentencePairs: true,
				contextItems: [item("mineru-5-0", p1.protectedText, 5)],
			})[0]?.status,
		).toBe("pending");
	});

	it("translates single-page runs with read-only neighbor context without wasting requests or leaking context items", async () => {
		const p4 = paragraphFromCharacters(
			"p4",
			4,
			{ x: 0, y: 0, w: 300, h: 120 },
			[],
			[],
			false,
		);
		p4.source = "Page 4 complete. Communications (optical";
		p4.protectedText = p4.source;
		const p5Context = {
			...item(
				"p5",
				"soliton communication, etc.); done. Extra page 5 sentence.",
				5,
			),
			raw: "soliton communication, etc.); done. Extra page 5 sentence.",
		};
		const updates: LayoutTranslateItem[][] = [];
		runTranslate.mockResolvedValueOnce(
			"[[1]] 第4页完成。\n\n[[2]] 通信（光孤子通信等）；完成。",
		);
		const out = await runLayoutRegionTranslate({
			items: [
				{ ...item("p4", p4.protectedText, 4), raw: p4.source, reflow: p4 },
			],
			contextItems: [p5Context],
			onUpdate: (next) => updates.push(next),
		});
		expect(runTranslate).toHaveBeenCalledTimes(1);
		const payload =
			(runTranslate.mock.calls[0]?.[0] as { text: string } | undefined)?.text ??
			"";
		expect(payload).toContain(
			"Communications (optical soliton communication, etc.); done.",
		);
		expect(payload).not.toContain("Extra page 5 sentence.");
		expect(out.map((i) => i.id)).toEqual(["p4"]);
		expect(updates.every((list) => list.every((i) => i.id === "p4"))).toBe(
			true,
		);
		expect(out[0]?.status).toBe("done");
		expect(out[0]?.translated).toContain("光孤子通信");
	});

	it("falls back to per-member reflow translation when MT reorders tokens across merged boundary", async () => {
		const p4 = paragraphFromCharacters(
			"p4",
			4,
			{ x: 0, y: 0, w: 300, h: 60 },
			[],
			[],
			false,
		);
		p4.source = "Given x and";
		p4.protectedText = "Given ⟪F0⟫ and";
		p4.formulas = [
			{
				id: "0",
				text: "x",
				box: { x: 0, y: 0, w: 5, h: 10 },
				characterIndexes: [],
				baselineOffset: 0,
			},
		];
		const p5 = paragraphFromCharacters(
			"p5",
			5,
			{ x: 0, y: 0, w: 300, h: 60 },
			[],
			[],
			false,
		);
		p5.source = "parameter y holds.";
		p5.protectedText = "parameter ⟪F0⟫ holds.";
		p5.formulas = [
			{
				id: "0",
				text: "y",
				box: { x: 0, y: 0, w: 5, h: 10 },
				characterIndexes: [],
				baselineOffset: 0,
			},
		];
		runTranslate
			// Merged request returns swapped token order (⟦1⟧ before ⟦0⟧)
			.mockResolvedValueOnce("满足 ⟦1⟧ 以及 ⟦0⟧。")
			// Fallback translates each member independently in local ID space
			.mockResolvedValueOnce("给定 ⟦0⟧ 以及")
			.mockResolvedValueOnce("参数 ⟦0⟧ 成立。");
		const out = await runLayoutRegionTranslate({
			items: [
				{ ...item("p4", p4.protectedText, 4), raw: p4.source, reflow: p4 },
				{ ...item("p5", p5.protectedText, 5), raw: p5.source, reflow: p5 },
			],
			onUpdate: () => {},
		});
		expect(out.map((i) => i.status)).toEqual(["done", "done"]);
		expect(out[0]?.translated).toBe("给定 ⟪F0⟫ 以及");
		expect(out[1]?.translated).toBe("参数 ⟪F0⟫ 成立。");
		expect(validReflowTranslation(p4, out[0]?.translated ?? "")).toBe(true);
		expect(validReflowTranslation(p5, out[1]?.translated ?? "")).toBe(true);
	});

	it("invalidates stale sidecar caches whose TOC block was split into dot fragments", () => {
		const tocText =
			"1 Introduction. . . . . . 1 1.1 Importance of Nonlinear Optics . . . . . 1";
		const live = { ...item("toc", tocText, 7), raw: tocText };
		const staleSidecar: LayoutTranslateSidecar = {
			schemaVersion: 2,
			source: {
				mode: "pdf-layout-translate",
				generatedAt: "",
				providerId: "tencenttransmart",
				sourceLang: "en",
				targetLang: "zh-CN",
				serviceKey: "",
			},
			items: [
				{
					...live,
					translated: "1 引言。.... 1 1.1 非线性光学的重要性。",
					sentences: [
						{
							quote: "1 Introduction.",
							source: "1 Introduction.",
							translated: "1 引言。",
						},
						{ quote: ".", source: ".", translated: "." },
						{
							quote: "1 1.1 Importance of Nonlinear Optics .",
							source: "1 1.1 Importance of Nonlinear Optics .",
							translated: "1 1.1 非线性光学的重要性。",
						},
					],
				},
			],
		};
		const applied = applyLayoutTranslateSidecar([live], staleSidecar, {
			requireReflowSentencePairs: true,
		});
		expect(applied[0]).toMatchObject({
			status: "pending",
			translated: undefined,
			sentences: undefined,
		});
	});
});

it("retries structural formulas with nonnumeric placeholders when MT interprets token IDs as quantities", async () => {
	runTranslate.mockReset();
	const reflow = paragraphFromCharacters(
		"p",
		0,
		{ x: 0, y: 0, w: 100, h: 30 },
		[],
		[],
		false,
	);
	reflow.source = "Factor x";
	reflow.protectedText = "Factor ⟪F0⟫";
	reflow.formulas = [
		{
			id: "0",
			text: "x",
			box: { x: 0, y: 0, w: 5, h: 10 },
			characterIndexes: [0],
			baselineOffset: 0,
		},
	];
	runTranslate
		.mockResolvedValueOnce("倍数 0")
		.mockImplementation(async (task) =>
			(task as { text: string }).text.replace("Factor", "倍数"),
		);
	const out = await runLayoutRegionTranslate({
		items: [{ ...item("p", reflow.protectedText, 0), reflow }],
		onUpdate: () => {},
	});
	expect(out[0].status).toBe("done");
	expect(out[0].translated).toContain("⟪F0⟫");
	expect(runTranslate.mock.calls[1]?.[0]).toMatchObject({
		text: "Factor ZXQAQXZ",
	});
});
it.each([false, true])(
	"retains style order when prose batch markers are damaged: %s",
	async (damaged) => {
		runTranslate.mockReset();
		const reflow = paragraphFromCharacters(
			"p",
			0,
			{ x: 0, y: 0, w: 100, h: 30 },
			[],
			[],
			false,
		);
		reflow.source = ". A word";
		reflow.protectedText = ". A ⟪S0⟫word⟪/S0⟫";
		reflow.styles = { "0": { ...reflow.style, bold: true } };
		runTranslate
			.mockResolvedValueOnce("坏结果")
			.mockResolvedValueOnce("坏结果")
			.mockResolvedValueOnce(damaged ? "一个词" : "[[1]] 一个\n\n[[2]] 词")
			.mockResolvedValueOnce("一个")
			.mockResolvedValueOnce("词");
		const out = await runLayoutRegionTranslate({
			items: [{ ...item("p", reflow.protectedText, 0), reflow }],
			onUpdate: () => {},
		});
		expect(out[0].status).toBe("done");
		expect(out[0].reflowFallback).toBe("protected-spans");
		expect(runTranslate).toHaveBeenCalledTimes(damaged ? 5 : 3);
		expect(runTranslate.mock.calls[2]?.[0]).toMatchObject({
			text: "[[1]] A \n\n[[2]] word",
		});
		expect(out[0].translated).toContain(". 一个");
		expect(out[0].translated).toContain("⟪S0⟫ 词 ⟪/S0⟫");
	},
);

describe("protected caption response recovery", () => {
	const missingResponse = "Unexpected Tencent Transmart translation response";
	function caption(styled = false) {
		const reflow = paragraphFromCharacters(
			"caption",
			2,
			{ x: 10, y: 20, w: 100, h: 30 },
			[],
			[],
			false,
		);
		reflow.source = styled ? "mask" : "x mask y";
		reflow.protectedText = styled ? "⟪S0⟫mask⟪/S0⟫" : "⟪F0⟫mask⟪F1⟫";
		if (styled) reflow.styles = { "0": { ...reflow.style, bold: true } };
		else
			reflow.formulas = ["x", "y"].map((text, index) => ({
				id: String(index),
				text,
				box: { x: index * 20, y: 0, w: 5, h: 10 },
				characterIndexes: [index],
				baselineOffset: 0,
			}));
		return {
			...item("caption", reflow.protectedText, 2, "figure_title"),
			raw: reflow.source,
			reflow,
		};
	}
	const requests = () =>
		runTranslate.mock.calls.map(([task]) => (task as { text: string }).text);
	const run = (items: LayoutTranslateItem[], signal?: AbortSignal) =>
		runLayoutRegionTranslate({ items, signal, onUpdate: () => {} });

	beforeEach(() => {
		runTranslate.mockReset();
	});

	it.each(["provider error", "empty", "styles"])(
		"recovers a short caption after %s without losing structure or anchors",
		async (mode) => {
			const input = caption(mode === "styles");
			if (mode === "empty") runTranslate.mockResolvedValueOnce(" ");
			else runTranslate.mockRejectedValueOnce(new Error(missingResponse));
			runTranslate.mockResolvedValueOnce("掩码");
			const [out] = await run([input]);
			expect(requests()).toEqual(["⟦0⟧mask⟦1⟧", "mask"]);
			expect(out).toMatchObject({
				id: input.id,
				pageIndex: input.pageIndex,
				bbox: input.bbox,
				status: "done",
				reflowFallback: "protected-spans",
				error: undefined,
				sentences: [{ quote: input.raw, source: input.source }],
			});
			expect(out.translated).toContain("掩码");
			expect(validReflowTranslation(input.reflow, out.translated ?? "")).toBe(
				true,
			);
		},
	);

	it("recovers when the nonnumeric placeholder retry also returns no translation", async () => {
		runTranslate
			.mockResolvedValueOnce("坏结果")
			.mockRejectedValueOnce(new Error(missingResponse))
			.mockResolvedValueOnce("掩码");
		const [out] = await run([caption()]);
		expect(requests()).toEqual(["⟦0⟧mask⟦1⟧", "ZXQAQXZmaskZXQBQXZ", "mask"]);
		expect(out.status).toBe("done");
		expect(validReflowTranslation(caption().reflow, out.translated ?? "")).toBe(
			true,
		);
	});

	it("also recovers protected links without a reflow paragraph", async () => {
		runTranslate
			.mockRejectedValueOnce(new Error(missingResponse))
			.mockResolvedValueOnce("掩码");
		const [out] = await run([
			item("link-caption", "https://example.org mask", 0, "figure_title"),
		]);
		expect(requests()).toEqual(["⟦0⟧ mask", "mask"]);
		expect(out.status).toBe("done");
		expect(out.translated).toBe("https://example.org 掩码");
	});

	it("recovers a missing response during the normal protected-token retry", async () => {
		runTranslate
			.mockResolvedValueOnce("坏结果")
			.mockRejectedValueOnce(new Error(missingResponse))
			.mockResolvedValueOnce("掩码");
		const [out] = await run([
			item("link-caption", "https://example.org mask", 0, "figure_title"),
		]);
		expect(requests()).toEqual(["⟦0⟧ mask", "⟦0⟧ mask", "mask"]);
		expect(out.translated).toBe("https://example.org 掩码");
	});

	it("retries a missing batch response per sentence and preserves independent body text", async () => {
		runTranslate.mockImplementation(async (task) => {
			const text = (task as { text: string }).text;
			if (text.includes("⟦")) throw new Error(missingResponse);
			return text === "mask" ? "掩码" : "正常正文。";
		});
		const [recovered, body] = await run([
			caption(),
			item("body", "Normal body.", 0),
		]);
		expect(requests()).toHaveLength(4);
		expect(requests()[0]).toContain("[[1]] ⟦0⟧mask⟦1⟧");
		expect(requests().slice(1)).toEqual(["⟦0⟧mask⟦1⟧", "mask", "Normal body."]);
		expect(recovered.status).toBe("done");
		expect(body.translated).toBe("正常正文。");
	});

	it("falls back to individual prose spans if their numbered payload returns no translation", async () => {
		const input = caption();
		input.reflow.source = "first x mask y";
		input.source = input.reflow.protectedText = "first ⟪F0⟫mask⟪F1⟫";
		input.raw = input.reflow.source;
		runTranslate
			.mockRejectedValueOnce(new Error(missingResponse))
			.mockRejectedValueOnce(new Error(missingResponse))
			.mockResolvedValueOnce("首先")
			.mockResolvedValueOnce("掩码");
		const [out] = await run([input]);
		expect(requests()).toEqual([
			"first ⟦0⟧mask⟦1⟧",
			"[[1]] first \n\n[[2]] mask",
			"first ",
			"mask",
		]);
		expect(out.status).toBe("done");
		expect(validReflowTranslation(input.reflow, out.translated ?? "")).toBe(
			true,
		);
	});

	it.each([
		"error sending request: connection refused",
		"Tencent Transmart failed (HTTP 401): invalid key",
		"Tencent Transmart failed (HTTP 429): rate limited",
		"Aborted",
	])("does not add content-recovery requests for %s", async (message) => {
		runTranslate.mockRejectedValue(new Error(message));
		const [out] = await run([caption()]);
		expect(requests()).toHaveLength(1);
		expect(out).toMatchObject({ status: "error", error: message });
	});

	it("does not turn a missing plain-text response into a new fallback request", async () => {
		runTranslate.mockRejectedValue(new Error(missingResponse));
		const [out] = await run([item("plain", "mask", 0)]);
		expect(requests()).toEqual(["mask"]);
		expect(out.status).toBe("error");
	});

	it("does not retry a failed prose recovery or publish partial translated text", async () => {
		runTranslate.mockRejectedValue(new Error(missingResponse));
		const [out] = await run([caption()]);
		expect(requests()).toEqual(["⟦0⟧mask⟦1⟧", "mask"]);
		expect(out).toMatchObject({ status: "error", translated: undefined });
		expect(out.sentences).toBeUndefined();
	});

	it("rejects protected markers invented in a prose-only response", async () => {
		runTranslate
			.mockRejectedValueOnce(new Error(missingResponse))
			.mockResolvedValueOnce("掩码 ⟦7⟧");
		const [out] = await run([caption()]);
		expect(out).toMatchObject({ status: "error", translated: undefined });
		expect(out.sentences).toBeUndefined();
	});

	it("keeps a multi-sentence caption untranslated if one prose recovery fails", async () => {
		const input = caption();
		input.raw = input.reflow.source = "x mask y. Another label.";
		input.source = input.reflow.protectedText = "⟪F0⟫mask⟪F1⟫. Another label.";
		runTranslate
			.mockRejectedValueOnce(new Error(missingResponse))
			.mockRejectedValueOnce(new Error(missingResponse))
			.mockResolvedValueOnce("掩码")
			.mockRejectedValueOnce(new Error(missingResponse));
		const [out] = await run([input]);
		expect(requests()).toHaveLength(4);
		expect(out).toMatchObject({ status: "error", translated: undefined });
		expect(out.sentences).toBeUndefined();
	});

	it("does not enter response recovery for a formula-only fragment", async () => {
		const input = caption();
		input.raw = input.reflow.source = "x y";
		input.source = input.reflow.protectedText = "⟪F0⟫⟪F1⟫";
		runTranslate.mockRejectedValueOnce(new Error(missingResponse));
		const [out] = await run([input]);
		expect(requests()).toEqual(["⟦0⟧⟦1⟧"]);
		expect(out.status).toBe("error");
	});

	it("does not publish a late prose recovery after cancellation", async () => {
		const controller = new AbortController();
		runTranslate
			.mockRejectedValueOnce(new Error(missingResponse))
			.mockImplementationOnce(async () => {
				controller.abort();
				return "掩码";
			});
		const [out] = await run([caption()], controller.signal);
		expect(requests()).toEqual(["⟦0⟧mask⟦1⟧", "mask"]);
		expect(out.status).toBe("skipped");
		expect(out.translated).toBeUndefined();
	});

	it("ignores a late missing response after cancellation", async () => {
		const controller = new AbortController();
		runTranslate.mockImplementationOnce(async () => {
			controller.abort();
			throw new Error(missingResponse);
		});
		const [out] = await run([caption()], controller.signal);
		expect(requests()).toHaveLength(1);
		expect(out.status).toBe("skipped");
		expect(out.translated).toBeUndefined();
	});

	it("does not add requests to a successfully translated protected caption", async () => {
		runTranslate.mockResolvedValueOnce("⟦0⟧掩码⟦1⟧");
		const [out] = await run([caption()]);
		expect(out.status).toBe("done");
		expect(requests()).toHaveLength(1);
		expect(out.reflowFallback).toBeUndefined();
	});
});

describe("stale sentence pairs", () => {
	function sidecar(
		entries: LayoutTranslateSidecar["items"],
	): LayoutTranslateSidecar {
		return {
			schemaVersion: 2,
			source: {
				mode: "pdf-layout-translate",
				generatedAt: "",
				providerId: "tencenttransmart",
				sourceLang: "en",
				targetLang: "zh-CN",
				serviceKey: "",
			},
			items: entries,
		};
	}

	it("drops a reflow cache whose Sec. split no longer matches one sentence", () => {
		const reflow = paragraphFromCharacters(
			"p",
			0,
			{ x: 0, y: 0, w: 100, h: 20 },
			[],
			[],
			false,
		);
		reflow.source = "See Sec. 5.1.";
		reflow.protectedText = "See Sec. 5.1.";
		const live = {
			...item("p", reflow.protectedText, 0),
			raw: reflow.source,
			reflow,
		};
		const applied = applyLayoutTranslateSidecar(
			[live],
			sidecar([
				{
					...live,
					translated: "见第 5.1 节。",
					sentences: [
						{
							quote: "See Sec.",
							source: "See Sec.",
							translated: "见第",
						},
						{
							quote: "5.1.",
							source: "5.1.",
							translated: "5.1 节。",
						},
					],
				},
			]),
			{ requireReflowSentencePairs: true },
		);
		expect(applied[0]).toMatchObject({
			status: "pending",
			translated: undefined,
			sentences: undefined,
		});
	});

	it("retranslates a chain whose cached quotes were cut at Sec.", () => {
		const left = {
			...item("left", "the agent queries the environment in", 0),
			raw: "the agent queries the environment in",
			readingOrder: 0,
		};
		const right = {
			...item("right", "sec. 5.1 today.", 0),
			raw: "sec. 5.1 today.",
			readingOrder: 1,
			bbox: { x: 0.55, y: 0.1, w: 0.35, h: 0.1 },
		};
		const quote = "the agent queries the environment in sec. 5.1 today.";
		const stale = applyLayoutTranslateSidecar(
			[left, right],
			sidecar([
				{
					...left,
					translated: "前半。",
					sentences: [
						{
							quote: "the agent queries the environment in sec.",
							source: "the agent queries the environment in sec.",
							translated: "前半。",
						},
					],
				},
				{
					...right,
					translated: "今天。",
					sentences: [
						{
							quote: "5.1 today.",
							source: "5.1 today.",
							translated: "今天。",
						},
					],
				},
			]),
			{ requireReflowSentencePairs: true },
		);
		expect(stale.map((entry) => entry.status)).toEqual(["pending", "pending"]);
		expect(stale.every((entry) => entry.sentences === undefined)).toBe(true);

		const fresh = applyLayoutTranslateSidecar(
			[left, right],
			sidecar([
				{
					...left,
					translated: "智能体在第 5.1 节查询环境。",
					sentences: [
						{
							quote,
							source: quote,
							translated: "智能体在第 5.1 节查询环境。",
							display: "智能体在",
						},
					],
				},
				{
					...right,
					translated: "今天查询。",
					sentences: [
						{
							quote,
							source: quote,
							translated: "智能体在第 5.1 节查询环境。",
							display: "今天查询。",
						},
					],
				},
			]),
			{ requireReflowSentencePairs: true },
		);
		expect(fresh.map((entry) => entry.status)).toEqual(["done", "done"]);
		expect(fresh[0]?.sentences?.[0]?.quote).toBe(quote);
	});

	it("keeps a chain translation that was stored without sentence pairs", () => {
		const block = item("solo", "Hello world. Next one.", 0);
		const applied = applyLayoutTranslateSidecar(
			[block],
			sidecar([
				{
					...block,
					translated: "你好。下一句。",
				},
			]),
			{ requireReflowSentencePairs: true },
		);
		expect(applied[0]).toMatchObject({
			status: "done",
			translated: "你好。下一句。",
		});
	});
});

// --- translation reliability (merged from pdf-layout-translate-reliable) ---

describe("PDF layout translation reliability", () => {
	it("keeps oversized source instead of truncating it", () => {
		const sentences = Array.from(
			{ length: 80 },
			(_, index) =>
				`Sentence ${index} carries source text that must survive splitting.`,
		);
		const source = sentences.join(" ");
		const chunks = splitLongLayoutTranslateSource(source);

		expect(chunks.length).toBeGreaterThan(1);
		expect(
			chunks.every((chunk) => chunk.length <= LAYOUT_TRANSLATE_MAX_CHARS),
		).toBe(true);
		expect(chunks.join(" ")).toBe(source);
	});

	it("hard-splits unbroken text without losing characters", () => {
		const source = "x".repeat(LAYOUT_TRANSLATE_MAX_CHARS * 2 + 137);
		const chunks = splitLongLayoutTranslateSource(source);

		expect(chunks.map((chunk) => chunk.length)).toEqual([
			LAYOUT_TRANSLATE_MAX_CHARS,
			LAYOUT_TRANSLATE_MAX_CHARS,
			137,
		]);
		expect(chunks.join("")).toBe(source);
	});
});

describe("isLayoutTranslateItemPainted", () => {
	it("paints completed or retained translations and keeps source visible while waiting", () => {
		expect(
			isLayoutTranslateItemPainted({ status: "done", translated: "已翻译" }),
		).toBe(true);
		expect(isLayoutTranslateItemPainted({ status: "running" })).toBe(false);
		expect(
			isLayoutTranslateItemPainted({ status: "running", translated: "旧译文" }),
		).toBe(true);
	});

	it("returns true for error items only when partial translation exists", () => {
		expect(
			isLayoutTranslateItemPainted({ status: "error", translated: "部分译文" }),
		).toBe(true);
		expect(isLayoutTranslateItemPainted({ status: "error" })).toBe(false);
		expect(
			isLayoutTranslateItemPainted({ status: "error", translated: "" }),
		).toBe(false);
	});

	it("returns false for pending or skipped items", () => {
		expect(isLayoutTranslateItemPainted({ status: "pending" })).toBe(false);
		expect(isLayoutTranslateItemPainted({ status: "skipped" })).toBe(false);
	});
});
