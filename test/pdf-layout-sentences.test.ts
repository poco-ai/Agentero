import { describe, expect, it } from "vitest";

import {
	draftChainLayoutSentences,
	draftChainSentences,
	draftReflowSentences,
	joinMemberQuotes,
	joinTranslatedDisplays,
	layoutTranslateSentenceNodes,
	matchingSentenceIndexes,
	paintSentenceTranslations,
	sentenceIndexesCoveredByQuote,
	splitLayoutSentences,
	splitMergedReflowTranslation,
	tintedSentenceIndexes,
} from "@/lib/pdf/layout/layout-sentences";
import { paragraphFromCharacters } from "@/lib/pdf/reflow/extract";
import {
	type Character,
	type CharacterStyle,
	validReflowTranslation,
} from "@/lib/pdf/reflow/types";
import {
	parseTocSourceLines,
	reassembleTocTranslation,
	splitTocTranslationParts,
} from "@/lib/pdf/toc";

describe("splitLayoutSentences", () => {
	it("returns one quote when the text has no sentence end", () => {
		expect(splitLayoutSentences("the agent queries the environment")).toEqual([
			"the agent queries the environment",
		]);
	});

	it("splits on . ! ? and CJK stops followed by space or the end", () => {
		expect(splitLayoutSentences("Hello world. Next one!")).toEqual([
			"Hello world.",
			"Next one!",
		]);
		expect(splitLayoutSentences("第一句。第二句？第三句！")).toEqual([
			"第一句。",
			"第二句？",
			"第三句！",
		]);
	});

	it("keeps et al., Fig., e.g., i.e., and decimals intact", () => {
		expect(
			splitLayoutSentences("Smith et al. showed this. Next sentence."),
		).toEqual(["Smith et al. showed this.", "Next sentence."]);
		expect(
			splitLayoutSentences("See Fig. 1 for the setup. Then stop."),
		).toEqual(["See Fig. 1 for the setup.", "Then stop."]);
		expect(splitLayoutSentences("Use it, e.g. the bound. Next.")).toEqual([
			"Use it, e.g. the bound.",
			"Next.",
		]);
		expect(splitLayoutSentences("That is, i.e. the limit. Next.")).toEqual([
			"That is, i.e. the limit.",
			"Next.",
		]);
		expect(splitLayoutSentences("The ratio is 0.5 today. Next.")).toEqual([
			"The ratio is 0.5 today.",
			"Next.",
		]);
		expect(splitLayoutSentences("It is 0.5. Next.")).toEqual([
			"It is 0.5.",
			"Next.",
		]);
	});

	it("does not merge a line-break hyphen", () => {
		expect(splitLayoutSentences("a repre- sentation. Next.")).toEqual([
			"a repre- sentation.",
			"Next.",
		]);
	});

	it("keeps a closing quote on the sentence it closes", () => {
		expect(splitLayoutSentences('He said "stop." Then left.')).toEqual([
			'He said "stop."',
			"Then left.",
		]);
	});

	it("keeps academic abbreviations and block-start enumerators intact", () => {
		expect(
			splitLayoutSentences(
				"The bound is discussed in Sec. 5.1 and Appendix A. Next.",
			),
		).toEqual(["The bound is discussed in Sec. 5.1 and Appendix A.", "Next."]);
		expect(
			splitLayoutSentences(
				"Fetching Unit (Sec. 3.2) that dispatches the function calls in parallel; (iii) an Executor (Sec. 3.3) that executes the dispatched tasks using the associated functions.",
			),
		).toEqual([
			"Fetching Unit (Sec. 3.2) that dispatches the function calls in parallel; (iii) an Executor (Sec. 3.3) that executes the dispatched tasks using the associated functions.",
		]);
		expect(
			splitLayoutSentences("Eq. (1) holds vs. the baseline. Next."),
		).toEqual(["Eq. (1) holds vs. the baseline.", "Next."]);
		expect(splitLayoutSentences("See Tab. 2 and Figs. 3-4. Next.")).toEqual([
			"See Tab. 2 and Figs. 3-4.",
			"Next.",
		]);
		expect(splitLayoutSentences("Cf. Lem. 1 and Thm. 2. Next.")).toEqual([
			"Cf. Lem. 1 and Thm. 2.",
			"Next.",
		]);
		expect(
			splitLayoutSentences("Dr. Ada and Prof. Lin, approx. No. 4. Next."),
		).toEqual(["Dr. Ada and Prof. Lin, approx. No. 4.", "Next."]);
		expect(splitLayoutSentences("1. The method starts here. Next.")).toEqual([
			"1. The method starts here.",
			"Next.",
		]);
		expect(splitLayoutSentences("2.1. Methods are described. Done.")).toEqual([
			"2.1. Methods are described.",
			"Done.",
		]);
		expect(
			splitLayoutSentences("A. The appendix holds the proof. Next."),
		).toEqual(["A. The appendix holds the proof.", "Next."]);
	});

	it("splits TOC dot-leader blocks by entry instead of slicing every dot", () => {
		const toc = [
			"1 Introduction. . . . . . . . . . 1",
			"1.1 Importance of Nonlinear Optics . . . . . . 1",
			"1.1.3 Nonlinear Optics Is a Basis of Photonic Technology . . . . 3",
			"References . . . . . . . . 21",
		].join(" ");
		expect(splitLayoutSentences(toc)).toEqual([
			"1 Introduction. . . . . . . . . . 1",
			"1.1 Importance of Nonlinear Optics . . . . . . 1",
			"1.1.3 Nonlinear Optics Is a Basis of Photonic Technology . . . . 3",
			"References . . . . . . . . 21",
		]);
	});

	it("splits dotless chapter entries preceding leader sub-entries in a TOC block", () => {
		const toc =
			"1 Introduction 1 1.1 Importance of Nonlinear Optics . . . . . 1 1.2 Summary . . . . . 5";
		expect(splitLayoutSentences(toc)).toEqual([
			"1 Introduction 1",
			"1.1 Importance of Nonlinear Optics . . . . . 1",
			"1.2 Summary . . . . . 5",
		]);
	});

	it("never cuts spaced dot runs into standalone single-period sentences", () => {
		expect(splitLayoutSentences("Wait . . . and continue.")).toEqual([
			"Wait . . . and continue.",
		]);
	});
});

describe("joinMemberQuotes", () => {
	it("keeps a hyphen that sits on the column break", () => {
		const joined = joinMemberQuotes(["the repre-", "sentation works. Next."]);
		expect(joined.text).toBe("the repre- sentation works. Next.");
		expect(joined.ranges).toEqual([
			{ memberIndex: 0, start: 0, end: "the repre-".length },
			{
				memberIndex: 1,
				start: "the repre- ".length,
				end: joined.text.length,
			},
		]);
	});
});

describe("joinTranslatedDisplays", () => {
	it("inserts a space for English and none for Chinese", () => {
		expect(joinTranslatedDisplays(["First.", "Second."], "en")).toBe(
			"First. Second.",
		);
		expect(joinTranslatedDisplays(["第一句。", "第二句。"], "zh-CN")).toBe(
			"第一句。第二句。",
		);
	});
});

describe("layoutTranslateSentenceNodes", () => {
	const sentences = [
		{ quote: "A.", source: "A.", translated: "第一句。" },
		{ quote: "B.", source: "B.", translated: "第二句。", display: "第二句。" },
	];

	it("joins without a space when the block translation has none", () => {
		expect(layoutTranslateSentenceNodes("第一句。第二句。", sentences)).toEqual(
			{
				gap: "",
				nodes: [
					{ index: 0, text: "第一句。" },
					{ index: 1, text: "第二句。" },
				],
			},
		);
	});

	it("inserts a space only when the block translation has one between slices", () => {
		expect(
			layoutTranslateSentenceNodes("First. Second.", [
				{ translated: "First." },
				{ translated: "Second." },
			]),
		).toEqual({
			gap: " ",
			nodes: [
				{ index: 0, text: "First." },
				{ index: 1, text: "Second." },
			],
		});
	});

	it("matches newline-joined TOC sentence slices", () => {
		expect(
			layoutTranslateSentenceNodes("1 引言 ... 1\n参考文献 ... 21", [
				{ translated: "1 引言 ... 1" },
				{ translated: "参考文献 ... 21" },
			]),
		).toEqual({
			gap: "\n",
			nodes: [
				{ index: 0, text: "1 引言 ... 1" },
				{ index: 1, text: "参考文献 ... 21" },
			],
		});
	});

	it("returns null when the pairs do not rebuild the block", () => {
		expect(
			layoutTranslateSentenceNodes("整段译文。", [
				{ translated: "只有一句。" },
			]),
		).toBeNull();
		expect(layoutTranslateSentenceNodes("整段译文。", undefined)).toBeNull();
	});
});

describe("matchingSentenceIndexes", () => {
	const sentences = [
		{ quote: "Alpha runs." },
		{ quote: "Beta follows." },
		{ quote: "Gamma ends." },
	];

	it("matches one sentence or a consecutive run, and nothing partial", () => {
		expect(matchingSentenceIndexes(sentences, "Beta follows.")).toEqual([1]);
		expect(
			matchingSentenceIndexes(sentences, "Alpha runs. Beta follows."),
		).toEqual([0, 1]);
		expect(
			matchingSentenceIndexes(sentences, "Alpha runs. Gamma ends."),
		).toEqual([]);
		expect(matchingSentenceIndexes(sentences, "runs.")).toEqual([]);
	});

	it("tints a sentence when a cross-box highlight contains it whole", () => {
		expect(
			sentenceIndexesCoveredByQuote(
				[{ quote: "Beta follows." }],
				"Alpha runs. Beta follows.",
			),
		).toEqual([0]);
	});

	it("matches a dropped period and ignores a fragment inside a sentence", () => {
		expect(sentenceIndexesCoveredByQuote(sentences, "Beta follows")).toEqual([
			1,
		]);
		expect(sentenceIndexesCoveredByQuote(sentences, "follows. Gamma")).toEqual(
			[],
		);
		expect(
			sentenceIndexesCoveredByQuote(
				[
					{
						quote:
							"We address this with Harbor Adapters , which unify diverse agentic evaluations.",
					},
				],
				"bor Adapters, which unify divers",
			),
		).toEqual([]);
		expect(sentenceIndexesCoveredByQuote(sentences, "runs")).toEqual([]);
	});

	it("unions page quotes and does not widen an exact sentence match", () => {
		expect(
			tintedSentenceIndexes(sentences, ["Gamma ends.", "Beta follows."]),
		).toEqual([2, 1]);
		expect(
			tintedSentenceIndexes(sentences, ["Alpha runs. Beta follows."]),
		).toEqual([0, 1]);
		expect(tintedSentenceIndexes(sentences, [])).toEqual([]);
	});
});

describe("draftChainSentences", () => {
	it("keeps a hyphen in the quote and heals it in the source", () => {
		const drafts = draftChainSentences([
			{
				raw: "A repre- sentation helps. It works.",
				source: "A representation helps. It works.",
				kind: "text",
			},
		]);
		expect(drafts.map((draft) => draft.quote)).toEqual([
			"A repre- sentation helps.",
			"It works.",
		]);
		expect(drafts[0]?.source).toBe("A representation helps.");
		expect(drafts[0]?.spans).toEqual([
			{ memberIndex: 0, rawLength: "A repre- sentation helps.".length },
		]);
	});

	it("records each member's overlap for a sentence cut by a column", () => {
		const drafts = draftChainSentences([
			{
				raw: "the agent queries the",
				source: "the agent queries the",
				kind: "text",
			},
			{
				raw: "environment and then updates its policy.",
				source: "environment and then updates its policy.",
				kind: "text",
			},
		]);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]?.spans).toEqual([
			{ memberIndex: 0, rawLength: "the agent queries the".length },
			{
				memberIndex: 1,
				rawLength: "environment and then updates its policy.".length,
			},
		]);
	});
});

describe("paintSentenceTranslations", () => {
	it("joins Chinese sentences without a space and omits a full-sentence display", () => {
		const drafts = draftChainSentences([
			{
				source: "First sentence. Second sentence.",
				kind: "text",
			},
		]);
		const painted = paintSentenceTranslations(
			drafts,
			["第一句。", "第二句。"],
			1,
			"zh-CN",
		);
		expect(painted[0]?.translated).toBe("第一句。第二句。");
		expect(painted[0]?.sentences?.[0]?.display).toBeUndefined();
		expect(painted[0]?.sentences?.[1]?.translated).toBe("第二句。");
	});

	it("stores the full sentence on every member and a display slice on each", () => {
		const drafts = draftChainSentences([
			{ source: "the agent queries the", kind: "text" },
			{
				source: "environment and then updates its policy.",
				kind: "text",
			},
		]);
		const painted = paintSentenceTranslations(
			drafts,
			["智能体查询环境。随后它更新自己的策略。"],
			2,
			"zh-CN",
		);
		expect(painted[0]?.translated).toBe("智能体查询环境。");
		expect(painted[1]?.translated).toBe("随后它更新自己的策略。");
		expect(painted[0]?.sentences?.[0]?.translated).toBe(
			"智能体查询环境。随后它更新自己的策略。",
		);
		expect(painted[0]?.sentences?.[0]?.display).toBe("智能体查询环境。");
		expect(painted[1]?.sentences?.[0]?.quote).toBe(
			painted[0]?.sentences?.[0]?.quote,
		);
	});

	it("joins multi-entry TOC translations with newlines so page and chapter numbers stay separated", () => {
		const drafts = draftChainSentences([
			{
				source:
					"1 Introduction . . . . . 1 1.1 Importance of Nonlinear Optics . . . . . 1 References . . . . . 21",
				kind: "text",
			},
		]);
		expect(drafts.every((d) => d.tocEntry)).toBe(true);
		const painted = paintSentenceTranslations(
			drafts,
			["1 引言 ... 1", "1.1 非线性光学的重要性 ... 1", "参考文献 ... 21"],
			1,
			"zh-CN",
		);
		expect(painted[0]?.translated).toBe(
			"1 引言 ... 1\n1.1 非线性光学的重要性 ... 1\n参考文献 ... 21",
		);
		expect(
			layoutTranslateSentenceNodes(
				painted[0]?.translated ?? "",
				painted[0]?.sentences,
			)?.gap,
		).toBe("\n");
	});
});

describe("TOC parsing and translation framing", () => {
	it("merges wrapped continuation lines and keeps unnumbered entries whole", () => {
		const entries = parseTocSourceLines([
			{ text: "1 Introduction . . . . . . 1", bold: true },
			{ text: "1.1.3 Nonlinear Optics Is a Basis of Photonic" },
			{ text: "Technology . . . . . . 3" },
			{ text: "References . . . . . . 21" },
			{ text: "2.1 Maxwell's Equations and Wave Equations in a" },
			{ text: "Nonlinear Medium . . . . . . 25" },
			{ text: "Appendix A Mathematical Tools . . . . . . 301" },
			{ text: "A.1 Vector Calculus . . . . . . 301" },
		]);
		expect(
			entries.map(({ number, title, page, level, hasLeader }) => ({
				number,
				title,
				page,
				level,
				hasLeader,
			})),
		).toEqual([
			{
				number: "1",
				title: "Introduction",
				page: "1",
				level: 0,
				hasLeader: true,
			},
			{
				number: "1.1.3",
				title: "Nonlinear Optics Is a Basis of Photonic Technology",
				page: "3",
				level: 2,
				hasLeader: true,
			},
			{
				number: "",
				title: "References",
				page: "21",
				level: 0,
				hasLeader: true,
			},
			{
				number: "2.1",
				title: "Maxwell's Equations and Wave Equations in a Nonlinear Medium",
				page: "25",
				level: 1,
				hasLeader: true,
			},
			{
				number: "",
				title: "Appendix A Mathematical Tools",
				page: "301",
				level: 0,
				hasLeader: true,
			},
			{
				number: "A.1",
				title: "Vector Calculus",
				page: "301",
				level: 1,
				hasLeader: true,
			},
		]);
	});

	it("decomposes and reassembles TOC entries while preserving reflow style tags", () => {
		const styled = splitTocTranslationParts(
			"⟪S0⟫1 Introduction⟪/S0⟫ . . . . . . 1",
		);
		expect(styled).toEqual({
			prefix: "⟪S0⟫1 ",
			title: "Introduction",
			suffix: "⟪/S0⟫ ... 1",
			sourceTitleHadTerminalStop: false,
		});
		expect(styled).not.toBeNull();
		if (styled) {
			expect(reassembleTocTranslation(styled, "引言。")).toBe(
				"⟪S0⟫1 引言⟪/S0⟫ ... 1",
			);
		}

		const unnumbered = splitTocTranslationParts("References . . . . . 21");
		expect(unnumbered).toEqual({
			prefix: "",
			title: "References",
			suffix: " ... 21",
			sourceTitleHadTerminalStop: false,
		});
		expect(unnumbered).not.toBeNull();
		if (unnumbered) {
			expect(reassembleTocTranslation(unnumbered, "参考文献。")).toBe(
				"参考文献 ... 21",
			);
		}
	});

	it("drafts one reflow sentence per logical TOC entry including wrapped lines", () => {
		const style: CharacterStyle = {
			font: "Times",
			size: 10,
			bold: false,
			italic: false,
			color: { r: 0, g: 0, b: 0 },
		};
		const rawLines = [
			"1.1.3 Nonlinear Optics Is a Basis of Photonic",
			"Technology . . . . . . 3",
			"References . . . . . . 21",
		];
		let idx = 0;
		const characters: Character[] = rawLines.flatMap((line, row) =>
			Array.from(line, (ch, col) => ({
				index: idx++,
				text: ch,
				box: { x: 10 + col * 5, y: 10 + row * 14, w: 5, h: 10 },
				visualBox: { x: 10 + col * 5, y: 12 + row * 14, w: 5, h: 7 },
				style,
			})),
		);
		const p = paragraphFromCharacters(
			"toc",
			7,
			{ x: 10, y: 10, w: 300, h: 60 },
			characters,
			[],
			false,
		);
		const drafts = draftReflowSentences(p);
		expect(drafts.map((d) => d.quote)).toEqual([
			"1.1.3 Nonlinear Optics Is a Basis of Photonic Technology . . . . . . 3",
			"References . . . . . . 21",
		]);
		expect(drafts.every((d) => d.tocEntry)).toBe(true);
	});
});

describe("draftChainLayoutSentences reflow cross-page merges", () => {
	function makeParagraph(
		id: string,
		pageIndex: number,
		source: string,
		protectedText = source,
		opts?: {
			formulas?: { id: string; text: string }[];
			styles?: string[];
		},
	) {
		const p = paragraphFromCharacters(
			id,
			pageIndex,
			{ x: 10, y: 10, w: 300, h: 80 },
			[],
			[],
			false,
		);
		p.source = source;
		p.protectedText = protectedText;
		if (opts?.formulas) {
			p.formulas = opts.formulas.map((f, i) => ({
				id: f.id,
				text: f.text,
				box: { x: i * 10, y: 0, w: 6, h: 10 },
				characterIndexes: [],
				baselineOffset: 0,
			}));
		}
		for (const sid of opts?.styles ?? []) {
			p.styles[sid] = { ...p.style, italic: true };
		}
		return p;
	}

	it("merges only unfinished boundary sentences while keeping inner sentences isolated", () => {
		const p0 = makeParagraph(
			"p0",
			4,
			"First done. Nonlinear optical communications (optical",
		);
		const p1 = makeParagraph(
			"p1",
			5,
			"soliton communication, etc.); done here. Final sentence.",
		);
		const drafts = draftChainLayoutSentences([
			{
				raw: p0.source,
				source: p0.protectedText,
				kind: "text",
				pageIndex: 4,
				reflow: p0,
			},
			{
				raw: p1.source,
				source: p1.protectedText,
				kind: "text",
				pageIndex: 5,
				reflow: p1,
			},
		]);
		expect(drafts.map((d) => d.quote)).toEqual([
			"First done.",
			"Nonlinear optical communications (optical soliton communication, etc.); done here.",
			"Final sentence.",
		]);
		expect(drafts[0]?.spans).toEqual([{ memberIndex: 0, rawLength: 11 }]);
		expect(drafts[1]?.spans.map((s) => s.memberIndex)).toEqual([0, 1]);
		expect(drafts[2]?.spans).toEqual([{ memberIndex: 1, rawLength: 15 }]);
	});

	it("remaps colliding formula/style IDs across 3 blocks and restores local IDs after split", () => {
		const p0 = makeParagraph(
			"p0",
			0,
			"Start x in bold",
			"Start ⟪F0⟫ in ⟪S0⟫bold⟪/S0⟫",
			{ formulas: [{ id: "0", text: "x" }], styles: ["0"] },
		);
		const p1 = makeParagraph(
			"p1",
			1,
			"middle y term",
			"⟪S0⟫middle ⟪F0⟫⟪/S0⟫ term",
			{ formulas: [{ id: "0", text: "y" }], styles: ["0"] },
		);
		const p2 = makeParagraph("p2", 2, "end z.", "end ⟪F0⟫.", {
			formulas: [{ id: "0", text: "z" }],
		});
		const drafts = draftChainLayoutSentences([
			{
				raw: p0.source,
				source: p0.protectedText,
				kind: "text",
				pageIndex: 0,
				reflow: p0,
			},
			{
				raw: p1.source,
				source: p1.protectedText,
				kind: "text",
				pageIndex: 1,
				reflow: p1,
			},
			{
				raw: p2.source,
				source: p2.protectedText,
				kind: "text",
				pageIndex: 2,
				reflow: p2,
			},
		]);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]?.source).toBe(
			"Start ⟪F0⟫ in ⟪S0⟫bold⟪/S0⟫ ⟪S1⟫middle ⟪F1⟫⟪/S1⟫ term end ⟪F2⟫.",
		);
		const firstDraft = drafts[0];
		expect(firstDraft).toBeDefined();
		if (!firstDraft) return;
		const slices = splitMergedReflowTranslation(
			firstDraft,
			"开始 ⟪F0⟫ 在 ⟪S0⟫粗体⟪/S0⟫，⟪S1⟫中间 ⟪F1⟫⟪/S1⟫ 项，结束 ⟪F2⟫。",
		);
		expect(slices).toEqual([
			"开始 ⟪F0⟫ 在 ⟪S0⟫粗体⟪/S0⟫，",
			"⟪S0⟫中间 ⟪F0⟫⟪/S0⟫ 项，",
			"结束 ⟪F0⟫。",
		]);
		expect(validReflowTranslation(p0, slices?.[0] ?? "")).toBe(true);
		expect(validReflowTranslation(p1, slices?.[1] ?? "")).toBe(true);
		expect(validReflowTranslation(p2, slices?.[2] ?? "")).toBe(true);

		// Reordered formula across member boundary returns null to trigger fallback.
		expect(
			splitMergedReflowTranslation(
				firstDraft,
				"开始 ⟪F1⟫ 在 ⟪S0⟫粗体⟪/S0⟫ ⟪S1⟫中间 ⟪F0⟫⟪/S1⟫ 项 结束 ⟪F2⟫。",
			),
		).toBeNull();
	});

	it("preserves openStyleBefore and closeStyleAfter across merged boundary", () => {
		const p0 = makeParagraph(
			"p0",
			0,
			"Head. Tail word",
			"⟪S0⟫Head. Tail word⟪/S0⟫",
			{ styles: ["0"] },
		);
		const p1 = makeParagraph(
			"p1",
			1,
			"continues. Last.",
			"⟪S0⟫continues. Last.⟪/S0⟫",
			{ styles: ["0"] },
		);
		const drafts = draftChainLayoutSentences([
			{
				raw: p0.source,
				source: p0.protectedText,
				kind: "text",
				pageIndex: 0,
				reflow: p0,
			},
			{
				raw: p1.source,
				source: p1.protectedText,
				kind: "text",
				pageIndex: 1,
				reflow: p1,
			},
		]);
		expect(drafts).toHaveLength(3);
		const merged = drafts[1];
		expect(merged).toBeDefined();
		if (!merged) return;
		expect(merged.openStyleBefore).toBe("0");
		expect(merged.closeStyleAfter).toBe("1");
		const painted = paintSentenceTranslations(
			drafts,
			["⟪S0⟫头。", "尾词⟪/S0⟫ ⟪S1⟫继续。", "最后。⟪/S0⟫"],
			2,
			"zh-CN",
		);
		expect(validReflowTranslation(p0, painted[0]?.translated ?? "")).toBe(true);
		expect(validReflowTranslation(p1, painted[1]?.translated ?? "")).toBe(true);
		expect(painted[0]?.sentences[1]?.translated).toBe("尾词 继续。");
	});

	it("skips merging when the boundary sentence alone exceeds the chain char cap or is TOC", () => {
		const longTail = `tail ${"word ".repeat(500)}`;
		const longHead = `more ${"word ".repeat(500)}end.`;
		const p0 = makeParagraph("p0", 0, longTail);
		const p1 = makeParagraph("p1", 1, longHead);
		expect(
			draftChainLayoutSentences([
				{
					raw: p0.source,
					source: p0.protectedText,
					kind: "text",
					pageIndex: 0,
					reflow: p0,
				},
				{
					raw: p1.source,
					source: p1.protectedText,
					kind: "text",
					pageIndex: 1,
					reflow: p1,
				},
			]),
		).toHaveLength(2);

		const toc = makeParagraph(
			"toc",
			0,
			"1 Intro . . . . . 1 1.1 Next . . . . . 2",
		);
		const body = makeParagraph("body", 1, "continues here.");
		expect(
			draftChainLayoutSentences([
				{
					raw: toc.source,
					source: toc.protectedText,
					kind: "text",
					pageIndex: 0,
					reflow: toc,
				},
				{
					raw: body.source,
					source: body.protectedText,
					kind: "text",
					pageIndex: 1,
					reflow: body,
				},
			]),
		).toHaveLength(3);
	});

	it("heals a cross-page hyphen in source while keeping it in quote for reflow members", () => {
		const p0 = makeParagraph("p0", 4, "optical fiber communica-");
		const p1 = makeParagraph("p1", 5, "tion across distance.");
		const drafts = draftChainLayoutSentences([
			{
				raw: p0.source,
				source: p0.protectedText,
				kind: "text",
				pageIndex: 4,
				reflow: p0,
			},
			{
				raw: p1.source,
				source: p1.protectedText,
				kind: "text",
				pageIndex: 5,
				reflow: p1,
			},
		]);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]?.quote).toBe(
			"optical fiber communica- tion across distance.",
		);
		expect(drafts[0]?.source).toBe(
			"optical fiber communication across distance.",
		);
	});
});
