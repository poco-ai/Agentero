import { expect, it } from "vitest";
import { sidebarContextRequest } from "@/lib/agent/context-request";
import { createEmptyThread } from "@/lib/pdf/ask";
import {
	pdfAskContextRequest,
	rememberPairedAskTranslation,
} from "@/lib/pdf/ask/prompt";

it("sends the PDF quote, page, and translation to the shared resolver", () => {
	const thread = createEmptyThread({
		paperPath: "papers/x",
		anchor: {
			page: 3,
			rects: [{ x: 0, y: 0, w: 0.1, h: 0.1 }],
			quote: "Transformer",
			trigger: "selection",
		},
	});
	rememberPairedAskTranslation(thread.id, "第一句。");
	const request = pdfAskContextRequest(thread);
	expect(request.surface).toBe("quick_chat");
	expect(request.anchors[0]).toMatchObject({
		kind: "selection",
		paperPath: "papers/x",
		page: 3,
		quote: "Transformer",
		translation: "第一句。",
	});
});

it("turns sidebar selections and mentions into anchors without plaza paths", () => {
	const request = sidebarContextRequest({
		contextPaths: ["papers/attention", "agentero:plaza/today"],
		selectionAnnotations: new Map([["sel-1", 1]]),
		selections: [
			{
				id: "sel-1",
				text: "scaled dot-product",
				sourcePath: "papers/attention/paper.pdf",
				origin: "pdf",
				page: 4,
				comment: "看这里",
				pinned: true,
			},
		],
	});
	expect(request?.surface).toBe("sidebar");
	expect(request?.anchors).toEqual([
		expect.objectContaining({
			kind: "selection",
			filePath: "papers/attention/paper.pdf",
			page: 4,
			quote: "scaled dot-product",
			comment: "看这里",
			annotation: 1,
		}),
		{ kind: "mention", filePath: "papers/attention" },
	]);
});

it("keeps web, plaza and chat evidence out of vault anchors", () => {
	const selections = [
		{
			sourcePath: "https://example.org/paper",
			sourceUrl: "https://example.org/paper",
			origin: "markdown" as const,
		},
		{ sourcePath: "agentero:plaza/arxiv-rec/1", origin: "markdown" as const },
		{ sourcePath: "Chat session-1", origin: "chat" as const },
	].map((source, i) => ({
		...source,
		id: String(i),
		text: "evidence",
		pinned: true,
	}));
	expect(sidebarContextRequest({ contextPaths: [], selections })).toBeNull();
});

it("orders numbered inline sources ahead of passive open file and avoids duplicating them", () => {
	const request = sidebarContextRequest({
		contextPaths: ["notes/example.md", "papers/2607.13705"],
		selections: [],
		sourceNumbers: new Map([["papers/2607.13705", 1]]),
		passiveFilePath: "notes/example.md",
	});
	expect(request?.anchors).toEqual([
		{ kind: "mention", filePath: "papers/2607.13705", source: 1 },
		{ kind: "mention", filePath: "notes/example.md", passive: true },
	]);
});

it("gives swapped inline mentions distinct [Source 1]/[Source 2] bindings even when one is passively open", () => {
	const aToB = sidebarContextRequest({
		contextPaths: ["notes/b.md", "papers/a"],
		selections: [],
		sourceNumbers: new Map([
			["papers/a", 1],
			["notes/b.md", 2],
		]),
		passiveFilePath: "notes/b.md",
	});
	const bToA = sidebarContextRequest({
		contextPaths: ["notes/b.md", "papers/a"],
		selections: [],
		sourceNumbers: new Map([
			["notes/b.md", 1],
			["papers/a", 2],
		]),
		passiveFilePath: "notes/b.md",
	});
	expect(aToB?.anchors).toEqual([
		{ kind: "mention", filePath: "papers/a", source: 1 },
		{ kind: "mention", filePath: "notes/b.md", source: 2 },
	]);
	expect(bToA?.anchors).toEqual([
		{ kind: "mention", filePath: "notes/b.md", source: 1 },
		{ kind: "mention", filePath: "papers/a", source: 2 },
	]);
});

it("passes attachment PDF filePath for quick-chat and sidebar PDF selections", () => {
	const thread = createEmptyThread({
		paperPath: "papers/x",
		sourcePdfKey: "attachments/Online Appendix.pdf",
		anchor: {
			page: 7,
			rects: [{ x: 0, y: 0, w: 0.1, h: 0.1 }],
			quote: "Robustness check",
			trigger: "selection",
		},
	});
	const askReq = pdfAskContextRequest(thread);
	expect(askReq.anchors[0]).toMatchObject({
		kind: "selection",
		paperPath: "papers/x",
		filePath: "papers/x/attachments/Online Appendix.pdf",
		page: 7,
		quote: "Robustness check",
	});

	const sidebarReq = sidebarContextRequest({
		contextPaths: ["papers/x"],
		selections: [
			{
				id: "sel-att",
				text: "Appendix Table A1",
				sourcePath: "papers/x",
				origin: "pdf",
				page: 3,
				sourcePdfKey: "attachments/Online Appendix.pdf",
				pinned: true,
			},
		],
	});
	expect(sidebarReq?.anchors[0]).toMatchObject({
		kind: "selection",
		filePath: "papers/x/attachments/Online Appendix.pdf",
		page: 3,
		quote: "Appendix Table A1",
	});
});
