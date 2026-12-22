import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import {
	encodeMentionToken,
	encodeVisualToken,
} from "@/lib/agent/composer-inline-tokens";
import type {
	BrowserVisualDraft,
	PdfVisualDraft,
} from "@/lib/agent/visual-context-store";
import type { PaperMetadata } from "@/lib/paper";
import {
	assembleTurnPrompt,
	paperContextBlock,
} from "@/lib/workspace/agent/turn-prompt";

const t = ((key: string) => key) as unknown as TFunction<"agent", undefined>;

const paper = {
	title: "Hilbert's sixth problem",
	authors: ["Yu Deng", "Zaher Hani"],
	year: 2025,
	publication: "arXiv",
	arxiv_id: "2503.01800",
	doi: null,
	abstract: "A derivation of fluid equations.",
} as unknown as PaperMetadata;

function assemble(extra: {
	isAcpCommand?: boolean;
	paper?: PaperMetadata | null;
}) {
	return assembleTurnPrompt({
		text: "总结当前论文",
		contextPaths: [],
		selections: [],
		visualDrafts: [],
		attachedImages: [],
		isAcpCommand: extra.isAcpCommand ?? false,
		paper: extra.paper ?? null,
		t,
	}).prompt;
}

describe("paperContextBlock", () => {
	it("includes public metadata and omits empty fields", () => {
		const block = paperContextBlock(paper, t);
		expect(block).toContain("composer.paperContext.heading");
		expect(block).toContain("Hilbert's sixth problem");
		expect(block).toContain("Yu Deng, Zaher Hani");
		expect(block).toContain("arXiv: 2503.01800");
		expect(block).toContain("A derivation of fluid equations.");
		// No DOI on this paper → no DOI line, and never a local path.
		expect(block).not.toContain("DOI:");
		expect(block).not.toContain("papers/");
	});

	it("caps the abstract and returns '' when nothing is known", () => {
		const huge = {
			...paper,
			abstract: "x".repeat(5000),
		} as PaperMetadata;
		const block = paperContextBlock(huge, t);
		expect(block.length).toBeLessThan(1600);
		expect(paperContextBlock({} as PaperMetadata, t)).toBe("");
	});
});

describe("assembleTurnPrompt paper context", () => {
	it("injects the paper block for a normal turn", () => {
		const prompt = assemble({ paper });
		expect(prompt).toContain("总结当前论文");
		expect(prompt).toContain("Hilbert's sixth problem");
	});

	it("omits the paper block for slash commands", () => {
		const prompt = assemble({ paper, isAcpCommand: true });
		expect(prompt).toBe("总结当前论文");
	});

	it("omits the paper block when no paper is focused", () => {
		expect(assemble({ paper: null })).toBe("总结当前论文");
	});
});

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
	it("strips the marker from the prompt and titles a chip-only turn by the chip", () => {
		const token = encodeMentionToken("notes/论文关系图.md");
		const chipOnly = assembleTurnPrompt({
			text: token,
			contextPaths: [],
			visualDrafts: [],
			attachedImages: [],
			isAcpCommand: false,
			t,
		});
		expect(chipOnly.prompt).not.toContain("{{m:");
		expect(chipOnly.historyTitle).toBe("@论文关系图.md");

		const withProse = assembleTurnPrompt({
			text: `帮我梳理 ${token}`,
			contextPaths: [],
			visualDrafts: [],
			attachedImages: [],
			isAcpCommand: false,
			t,
		});
		expect(withProse.prompt).toBe("帮我梳理");
		expect(withProse.historyTitle).toBe("帮我梳理");
	});
});
