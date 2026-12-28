import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import {
	encodeCommandToken,
	encodeMentionToken,
	encodeSkillToken,
	encodeVisualToken,
} from "@/lib/agent/composer-inline-tokens";
import {
	arxivRecMentionPath,
	registerPlazaMentionEntries,
} from "@/lib/agent/plaza-mention";
import type {
	BrowserVisualDraft,
	PdfVisualDraft,
} from "@/lib/agent/visual-context-store";
import { assembleTurnPrompt } from "@/lib/workspace/agent/turn-prompt";

const t = ((key: string) => key) as unknown as TFunction<"agent", undefined>;

const browser: BrowserVisualDraft = {
	kind: "browser",
	id: "web",
	comment: "Explain the chart",
	image: { data: "web-crop", mimeType: "image/png" },
	source: {
		url: "https://example.org/chart",
		title: "Live chart",
		capturedAt: "2026-06-20T12:00:00Z",
		mode: "region",
		text: "Chart caption",
		rect: { x: 12, y: 20, width: 100, height: 80 },
		viewport: { width: 1024, height: 768 },
	},
};
const pdf: PdfVisualDraft = {
	id: "pdf",
	page: 7,
	paperPath: "papers/a",
	rects: [],
	comment: "PDF note",
	image: { data: "pdf-crop", mimeType: "image/png" },
};

function visualTurn(
	text: string,
	visualDrafts: (BrowserVisualDraft | PdfVisualDraft)[],
) {
	return assembleTurnPrompt({
		text,
		visualDrafts,
		contextPaths: [],
		attachedImages: [{ data: "paste", mimeType: "image/png" }],
		isAcpCommand: false,
		t,
	});
}

describe("assembleTurnPrompt visual sources", () => {
	it.each(["", "Analyze this capture"])(
		"sends browser context without markers: %s",
		(text) => {
			const result = visualTurn(text, [browser]);
			expect(result.prompt).toContain("Browser annotation — Live chart");
			expect(result.prompt).toContain("Source URL: https://example.org/chart");
			expect(result.prompt).toContain("Target: region · region");
			expect(result.prompt).not.toMatch(/(?:— page |Page: )\d+/);
			expect(result.prompt).not.toContain("research paper PDF");
			expect(result.images?.map((image) => image.data)).toEqual([
				"web-crop",
				"paste",
			]);
			expect(result.visualAnnotations?.[0]).toEqual(browser);
			expect(result.visualAnnotations?.[0]).not.toHaveProperty("page");
			expect(result.visualAnnotations?.[0]).not.toHaveProperty("paperPath");
		},
	);

	it("keeps mixed plain fallback and snapshot images in input order", () => {
		const result = visualTurn("Compare", [browser, pdf]);
		expect(result.prompt).toContain("## Annotation 1\nBrowser annotation");
		expect(result.prompt).toContain(
			"## Annotation 2\nVisual annotation — page 7",
		);
		expect(result.images?.map((image) => image.data)).toEqual([
			"web-crop",
			"pdf-crop",
			"paste",
		]);
		expect(result.visualAnnotations?.map((visual) => visual.id)).toEqual([
			"web",
			"pdf",
		]);
		const snapshot = result.visualAnnotations?.[0];
		if (snapshot?.kind !== "browser")
			throw new Error("Missing browser snapshot");
		expect(snapshot.source).not.toBe(browser.source);
		expect(snapshot.source.rect).not.toBe(browser.source.rect);
	});

	it("retains unmarked historical browser context beside a positioned PDF", () => {
		const result = visualTurn(`Compare ${encodeVisualToken("pdf")}`, [
			browser,
			pdf,
		]);
		expect(result.prompt).toContain(
			"## Annotation 1\nVisual annotation — page 7",
		);
		expect(result.prompt).toContain(
			"## Annotation 2\nBrowser annotation — Live chart",
		);
		expect(result.images?.map((image) => image.data)).toEqual([
			"pdf-crop",
			"web-crop",
			"paste",
		]);
	});

	it("preserves the legacy PDF-only fallback", () => {
		const result = visualTurn("", [pdf]);
		expect(result.prompt).toContain("research paper PDF");
		expect(result.prompt).toContain("Annotation 1 — page 7");
		expect(result.prompt).not.toContain("Browser annotation");
	});
});

describe("assembleTurnPrompt inline chips", () => {
	it("preserves inline mention position as [Source N] and avoids empty chip-only prompts", () => {
		const token = encodeMentionToken("notes/论文关系图.md");
		const chipOnly = assembleTurnPrompt({
			text: token,
			contextPaths: ["notes/论文关系图.md"],
			visualDrafts: [],
			attachedImages: [],
			isAcpCommand: false,
			t,
		});
		expect(chipOnly.prompt).toBe("[Source 1]");
		expect(chipOnly.prompt).not.toContain("{{m:");
		expect(chipOnly.historyTitle).toBe("@论文关系图.md");

		const withProse = assembleTurnPrompt({
			text: `帮我梳理 ${token}`,
			contextPaths: ["notes/论文关系图.md"],
			visualDrafts: [],
			attachedImages: [],
			isAcpCommand: false,
			t,
		});
		expect(withProse.prompt).toBe("帮我梳理 [Source 1]");
		expect(withProse.historyTitle).toBe("帮我梳理 @论文关系图.md");
	});

	it("preserves repeated mentions with one shared [Source N] and inline skill positions", () => {
		const paper = encodeMentionToken("papers/2607.13705");
		const note = encodeMentionToken("notes/summary.md");
		const skill = encodeSkillToken("paper-reader");
		const res = assembleTurnPrompt({
			text: `使用 ${skill} 阅读 ${paper}，将核心方法写入 ${note}，再对照 ${paper} 校验`,
			contextPaths: ["papers/2607.13705", "notes/summary.md"],
			visualDrafts: [],
			attachedImages: [],
			isAcpCommand: false,
			t,
		});
		expect(res.prompt).toBe(
			"使用 [Skill: paper-reader] 阅读 [Source 1]，将核心方法写入 [Source 2]，再对照 [Source 1] 校验",
		);
	});

	it("numbers inline plaza mentions in the same [Source N] series as vault mentions", () => {
		const plazaPath = arxivRecMentionPath("2409.12345");
		registerPlazaMentionEntries([
			{
				path: plazaPath,
				source: "arxiv-rec",
				title: "Scaling Laws for Sparse Towers",
				url: "https://arxiv.org/abs/2409.12345",
				abstract: "Sparse transformer study.",
				publishedAt: "2026-09-18",
				sourceLabel: "arXiv Daily",
			},
		]);
		try {
			const res = assembleTurnPrompt({
				text: `对比 ${encodeMentionToken("papers/local")} 和 ${encodeMentionToken(plazaPath)}`,
				contextPaths: ["papers/local", plazaPath],
				visualDrafts: [],
				attachedImages: [],
				isAcpCommand: false,
				t,
			});
			expect(res.prompt).toContain("对比 [Source 1] 和 [Source 2]");
			expect(res.prompt).toContain(
				"### [Source 2] Scaling Laws for Sparse Towers",
			);
		} finally {
			registerPlazaMentionEntries([]);
		}
	});

	it("keeps ACP native command prefix and inline reference arguments intact", () => {
		const bare = assembleTurnPrompt({
			text: "/compact",
			contextPaths: [],
			visualDrafts: [],
			attachedImages: [],
			isAcpCommand: true,
			t,
		});
		expect(bare.prompt).toBe("/compact");

		const withMention = assembleTurnPrompt({
			text: `${encodeCommandToken("/review")} ${encodeMentionToken("src/app.ts")}`,
			contextPaths: ["src/app.ts"],
			visualDrafts: [],
			attachedImages: [],
			isAcpCommand: true,
			t,
		});
		expect(withMention.prompt).toBe("/review [Source 1]");
	});
});
