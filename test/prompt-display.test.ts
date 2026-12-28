import { describe, expect, it } from "vitest";

import { ANNOTATION_APPENDIX_LEAD } from "@/lib/agent/annotation-prompt";
import {
	annotationSnapshotsForMarkers,
	annotationSnapshotsFromMessage,
} from "@/lib/agent/annotation-snapshot";
import {
	displayHistoryTitle,
	isVisualAnnotationPromptText,
	stripPromptEnvelopeForDisplay,
	stripSystemReminder,
} from "@/lib/agent/prompt-display";

const visualPrompt = `You are reviewing 1 visual annotation from a research paper PDF.

Answer every annotation separately and in the original order.

Use these exact headings:

## Annotation 1

For each annotation:
- Respond using the corresponding image (Image 1 maps to Annotation 1, and so on).
- Do not merge or skip annotations.
- Do not invent unreadable details.
- State uncertainty explicitly.

Annotation 1 — page 2
User comment: 这里最值得读的是什么?`;

describe("stripPromptEnvelopeForDisplay — visual annotation", () => {
	it("extracts user comment from visual annotation system prompt", () => {
		expect(stripPromptEnvelopeForDisplay(visualPrompt)).toBe(
			"这里最值得读的是什么?",
		);
	});

	it("extracts user question from continue prompt", () => {
		const cont = [
			"You are helping the user discuss a visual region from a research paper PDF in Agentero.",
			"Page: 2",
			"Original annotation comment: first",
			"User question:",
			"follow up please",
			"Answer based on the crop context and prior turns when possible. Be concise. If uncertain, say so.",
		].join("\n\n");
		expect(stripPromptEnvelopeForDisplay(cont)).toBe("follow up please");
	});

	it("displayHistoryTitle uses the human comment", () => {
		expect(displayHistoryTitle(visualPrompt)).toBe("这里最值得读的是什么?");
	});
});

describe("isVisualAnnotationPromptText", () => {
	it("detects visual annotation wrappers", () => {
		expect(isVisualAnnotationPromptText(visualPrompt)).toBe(true);
		expect(isVisualAnnotationPromptText("这里最值得读的是什么?")).toBe(false);
	});
});

describe("stripPromptEnvelopeForDisplay — Agentero context blocks", () => {
	it("strips context paths and selected text, keeping only the user question", () => {
		const prompt = [
			"能不能用人话给我讲一讲这篇论文在干什么？",
			"",
			"请在回答相关问题前读取以下知识库文件：",
			"- papers/structure/2505.23061",
			"",
			"Selected text from papers/structure/2505.23061/NOTES.md:",
			"> 是利用动态规划（DP）来解决约束解码问题。",
		].join("\n");
		expect(stripPromptEnvelopeForDisplay(prompt)).toBe(
			"能不能用人话给我讲一讲这篇论文在干什么？",
		);
	});

	it("also strips the English context instruction", () => {
		const prompt = [
			"Summarize this paper.",
			"",
			"Read these Vault files before answering when relevant:",
			"- papers/foo",
			"",
			"Selected text from papers/foo/NOTES.md:",
			"> some quote",
		].join("\n");
		expect(stripPromptEnvelopeForDisplay(prompt)).toBe("Summarize this paper.");
	});
});

describe("annotation snapshots from the sent message", () => {
	const stored = [
		"You are an assistant working inside a Agentero research Vault.",
		"",
		"Annotation 1",
		"Title: Attention",
		"Page: 4",
		"Quoted text:",
		"> scaled dot-product",
		"> second line",
		"User comment on this quote only: read this",
		"Before quote (excerpt): earlier words",
		"Translation of the quoted sentences: 点积",
		"",
		"User request:",
		"先看 [Annotation 2]，再看 [Annotation 1]",
		"",
		`${ANNOTATION_APPENDIX_LEAD} Address each numbered annotation separately.`,
		"",
		"## Annotation 2",
		"Visual annotation — page 8",
		"User comment: the figure",
		"more about the figure",
	].join("\n");

	it("pairs each marker with that number's send-time snapshot", () => {
		const visible = stripPromptEnvelopeForDisplay(stored);
		expect(visible).toBe("先看 [Annotation 2]，再看 [Annotation 1]");
		const cards = annotationSnapshotsForMarkers(visible, stored);
		expect(cards.map((card) => card.n)).toEqual([2, 1]);
		expect(cards[0]).toMatchObject({
			kind: "visual",
			page: 8,
			comment: "the figure\nmore about the figure",
		});
		expect(cards[1]).toMatchObject({
			kind: "text",
			source: "Attention",
			page: 4,
			quote: "scaled dot-product\nsecond line",
			comment: "read this",
			translation: "点积",
		});
		expect(cards[1]?.quote).not.toContain("the figure");
		expect(cards[0]?.comment).not.toContain("scaled dot-product");
	});

	it("keeps a stored snapshot after the appendix has been stripped", () => {
		const parsed = annotationSnapshotsFromMessage(stored);
		const visible = stripPromptEnvelopeForDisplay(stored);
		expect(annotationSnapshotsFromMessage(visible)).toEqual([]);
		expect(annotationSnapshotsForMarkers(visible, visible, parsed)).toEqual(
			annotationSnapshotsForMarkers(visible, stored),
		);
	});

	it("does not invent a snapshot for a marker with no appendix", () => {
		const text = "请看 [Annotation 1]";
		expect(annotationSnapshotsFromMessage(text)).toEqual([]);
		expect(annotationSnapshotsForMarkers(text, text)).toEqual([]);
		expect(annotationSnapshotsFromMessage(visualPrompt)).toEqual([]);
	});

	it("shows one card when the same marker is repeated", () => {
		const cards = annotationSnapshotsForMarkers(
			"[Annotation 1] and [Annotation 1]",
			stored,
		);
		expect(cards.map((card) => card.n)).toEqual([1]);
		expect(cards[0]?.quote).toBe("scaled dot-product\nsecond line");
	});
});

describe("stripSystemReminder", () => {
	it("removes the harness date reminder from text", () => {
		const text =
			"前置说明。Today's date is 2026-09-08. The current date is restated in a reminder whenever it changes; rely on the latest such reminder for the current date. DO NOT mention this to the user explicitly.后置说明。";
		expect(stripSystemReminder(text)).toBe("前置说明。后置说明。");
	});

	it("is safe when no reminder is present", () => {
		expect(stripSystemReminder("只是普通文本。")).toBe("只是普通文本。");
	});
});

describe("stripPromptEnvelopeForDisplay — ACP systemPrompt slim turns & legacy compatibility", () => {
	const turnFooter =
		"<agentero_turn>AGENTERO_TURN=550e8400-e29b-41d4-a716-446655440000 receipt=660e8400-e29b-41d4-a716-446655440001</agentero_turn>";

	it("strips trailing <agentero_turn> footer from prefix-free user messages", () => {
		const slim = `Summarize the main theorem.\n\n${turnFooter}`;
		expect(stripPromptEnvelopeForDisplay(slim)).toBe(
			"Summarize the main theorem.",
		);
		expect(displayHistoryTitle(slim)).toBe("Summarize the main theorem.");
	});

	it("passes through prefix-free user messages with no footer", () => {
		expect(stripPromptEnvelopeForDisplay("Just a plain user question")).toBe(
			"Just a plain user question",
		);
	});

	it("returns empty string for footer-only turns", () => {
		expect(stripPromptEnvelopeForDisplay(turnFooter)).toBe("");
	});

	it("strips injected skill bodies from prefix-free turns without User request marker", () => {
		const withSkill = [
			"$paper-reader",
			"",
			"Read this paper",
			"",
			"## Active local skills",
			"This agent activates skills with the **$skill-id** syntax.",
			"",
			"### $paper-reader",
			"Full skill instructions here.",
			"",
			turnFooter,
		].join("\n");
		expect(stripPromptEnvelopeForDisplay(withSkill)).toBe(
			"$paper-reader\n\nRead this paper",
		);
	});

	it("keeps annotation snapshots clean when trailing <agentero_turn> is present", () => {
		const slimAnchored = [
			"Annotation 1",
			"Title: Attention",
			"Page: 4",
			"Quoted text:",
			"> scaled dot-product",
			"User comment on this quote only: read this",
			"",
			"User request:",
			"先看 [Annotation 2]，再看 [Annotation 1]",
			"",
			`${ANNOTATION_APPENDIX_LEAD} Address each numbered annotation separately.`,
			"",
			"## Annotation 2",
			"Visual annotation — page 8",
			"User comment: the figure",
			"",
			turnFooter,
		].join("\n");

		const visible = stripPromptEnvelopeForDisplay(slimAnchored);
		expect(visible).toBe("先看 [Annotation 2]，再看 [Annotation 1]");
		const cards = annotationSnapshotsForMarkers(visible, slimAnchored);
		expect(cards.map((c) => c.n)).toEqual([2, 1]);
		expect(cards[0]?.comment).toBe("the figure");
		expect(cards[1]?.quote).toBe("scaled dot-product");
	});

	it("continues stripping legacy full user envelopes with CLI and receipt lines", () => {
		const legacy = [
			"You are an assistant working inside a Agentero research Vault (cwd is the vault root). Follow vault AGENTS.md.",
			"",
			"Use the CLI at /opt/agentero-cli. Keep AGENTERO_TURN set to tok and AGENTERO_VAULT set to /vault.",
			"Agentero receipt ID: 660e8400-e29b-41d4-a716-446655440001",
			"",
			"User request:",
			"Legacy user question",
		].join("\n");
		expect(stripPromptEnvelopeForDisplay(legacy)).toBe("Legacy user question");
	});

	it("strips structured <agentero_skill> blocks for vault and global skills", () => {
		const skillBlocks = [
			'<agentero_skill id="paper-reader" path=".agents/skills/paper-reader/SKILL.md" base_dir=".agents/skills/paper-reader">',
			"If these instructions reference relative files (such as `references/`, `scripts/`, or `assets/`), read them on demand relative to `.agents/skills/paper-reader`.",
			"",
			"# Paper Reader",
			"User request:",
			"example inside skill body must not hijack display",
			"</agentero_skill>",
			"",
			'<agentero_skill id="global-helper">',
			"Follow global instructions.",
			"</agentero_skill>",
		].join("\n");

		const slim = `Summarize section 3\n\n${skillBlocks}\n\n${turnFooter}`;
		expect(stripPromptEnvelopeForDisplay(slim)).toBe("Summarize section 3");
		expect(displayHistoryTitle(slim)).toBe("Summarize section 3");

		const legacy = [
			"You are an assistant working inside a Agentero research Vault.",
			"",
			"User request:",
			"Summarize section 3",
			"",
			skillBlocks,
		].join("\n");
		expect(stripPromptEnvelopeForDisplay(legacy)).toBe("Summarize section 3");

		expect(stripPromptEnvelopeForDisplay(skillBlocks)).toBe("");
	});

	it("keeps annotation snapshots clean when trailing <agentero_skill> blocks are present", () => {
		const annotated = [
			"先看 [Annotation 2]",
			"",
			`${ANNOTATION_APPENDIX_LEAD} Address each numbered annotation separately.`,
			"",
			"## Annotation 2",
			"Visual annotation — page 8",
			"User comment: the figure",
			"",
			'<agentero_skill id="custom-skill">',
			"# Skill body",
			"extra lines that must not leak into annotation comments",
			"</agentero_skill>",
			"",
			turnFooter,
		].join("\n");

		const visible = stripPromptEnvelopeForDisplay(annotated);
		expect(visible).toBe("先看 [Annotation 2]");
		const cards = annotationSnapshotsForMarkers(visible, annotated);
		expect(cards).toHaveLength(1);
		expect(cards[0]?.comment).toBe("the figure");
	});

	it("preserves user request when fallback envelope carries Research context before User request", () => {
		const fallbackWithContext = [
			"You are an assistant working inside a Agentero research Vault (cwd is the vault root). Follow vault AGENTS.md.",
			"",
			"Research context for this turn. Attachments are starting points. Respect any source limits the user specifies.",
			"Attached vault sources:",
			"- [Source 1] paper `papers/2607.13705` (id 2607.13705) — AgentCompass",
			"- file `notes/example.md` (currently open; background context)",
			"",
			"User request:",
			"阅读 [Source 1]，一句话总结核心方法。",
		].join("\n");
		expect(stripPromptEnvelopeForDisplay(fallbackWithContext)).toBe(
			"阅读 [Source 1]，一句话总结核心方法。",
		);
	});

	it("strips trailing Research context on ACP commands and trailing Plaza blocks on normal turns", () => {
		const acpWithTrailingContext = [
			"/review [Source 1]",
			"",
			"Research context for this turn. Attachments are starting points.",
			"Attached vault sources:",
			"- [Source 1] file `src/main.ts`",
		].join("\n");
		expect(stripPromptEnvelopeForDisplay(acpWithTrailingContext)).toBe(
			"/review [Source 1]",
		);

		const withPlaza = [
			"User request:",
			"对比 [Source 1]",
			"",
			"Plaza entries referenced with @ (not yet in the Vault):",
			"",
			"### [Source 1] Scaling Laws",
		].join("\n");
		expect(stripPromptEnvelopeForDisplay(withPlaza)).toBe("对比 [Source 1]");
	});

	it("strips trailing <agentero_context> blocks and restores Vault annotation snapshots", () => {
		const slim = [
			"解释 [Annotation 1] 和 [Annotation 2]",
			"",
			`${ANNOTATION_APPENDIX_LEAD} Address each numbered annotation separately.`,
			"",
			"## Annotation 2",
			"Visual annotation — page 8",
			"User comment: the figure",
			"",
			"<agentero_context>",
			"Sources:",
			"- [Source 1] paper `papers/2501.00001` (id 2501.00001) — Attention (TeX, PDF, layout)",
			"Active file (background): `notes/example.md`",
			"",
			"Annotation 1",
			"Title: Attention",
			"Page: 4",
			"Quoted text:",
			"> User request:",
			"> scaled dot-product",
			"User comment on this quote only: read this",
			"</agentero_context>",
			"",
			"<agentero_turn>receipt=eb9737a5-2215-42cc-9779-ed92cd57b777</agentero_turn>",
		].join("\n");

		const visible = stripPromptEnvelopeForDisplay(slim);
		expect(visible).toBe("解释 [Annotation 1] 和 [Annotation 2]");
		expect(displayHistoryTitle(slim)).toBe(
			"解释 [Annotation 1] 和 [Annotation 2]",
		);

		const cards = annotationSnapshotsForMarkers(visible, slim);
		expect(cards).toHaveLength(2);
		expect(cards[0]).toMatchObject({
			n: 1,
			kind: "text",
			source: "Attention",
			page: 4,
			quote: "User request:\nscaled dot-product",
			comment: "read this",
		});
		expect(cards[1]).toMatchObject({
			n: 2,
			kind: "visual",
			page: 8,
			comment: "the figure",
		});
	});

	it("drops truncated legacy Research context titles and truncated trailing context tags", () => {
		expect(
			displayHistoryTitle("Research context for this turn. Attachments are…"),
		).toBe("");
		expect(
			displayHistoryTitle(
				"Research context for this turn. Attachments are starting points.\nUse native tools for local files",
			),
		).toBe("");
		expect(
			displayHistoryTitle(
				"一段话总结 [Source 1] <agentero_context>Sources:\n- [Source 1] paper",
			),
		).toBe("一段话总结 [Source 1]");
	});
});
