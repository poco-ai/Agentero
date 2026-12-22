/**
 * Completion and embed rendering must not write to the vault: orphan reconcile
 * and the legacy annotations migration belong to the PDF viewer's load path.
 */
import { PdfAnnotationSubtype } from "@embedpdf/models";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const files = new Map<string, string>();
	const writes: string[] = [];
	return {
		files,
		writes,
		save: vi.fn(),
		readVaultFile: vi.fn(async (path: string) => {
			const raw = files.get(path);
			if (raw === undefined) {
				throw new Error(`The system cannot find the file. (os error 2)`);
			}
			return raw;
		}),
		writeVaultFile: vi.fn(async (path: string, data: string) => {
			writes.push(path);
			files.set(path, data);
		}),
		writeVaultBytes: vi.fn(async (path: string) => {
			writes.push(path);
		}),
		removeVaultPath: vi.fn(async () => {}),
		readDir: vi.fn(async (dir: string) =>
			[...files.keys()]
				.filter((path) => path.startsWith(`${dir}/`))
				.map((path) => ({ name: path.slice(dir.length + 1) })),
		),
	};
});

vi.mock("@/lib/platform/tauri", () => ({ isTauri: () => true }));
vi.mock("@/lib/platform/ipc", () => ({
	callCommand: async (fn: () => unknown) => fn(),
}));
vi.mock("@/generated/bindings", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("@/generated/bindings")>();
	return {
		...original,
		commands: { ...original.commands, pdfSaveAnnotations: mocks.save },
	};
});
vi.mock("@/lib/vault", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/vault")>();
	return {
		...original,
		readVaultFile: mocks.readVaultFile,
		writeVaultFile: mocks.writeVaultFile,
		writeVaultBytes: mocks.writeVaultBytes,
		removeVaultPath: mocks.removeVaultPath,
	};
});
vi.mock("@tauri-apps/plugin-fs", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("@tauri-apps/plugin-fs")>();
	return { ...original, readDir: mocks.readDir };
});

import {
	listPdfVisualTraces,
	readPdfVisualTraces,
	resetPendingVisualTracesForTests,
} from "@/lib/pdf/agent-trace";
import {
	listPaperAnnotationSummaries,
	lookupAnnotationRef,
} from "@/lib/pdf/annotation-ref";
import {
	loadAnnotationItems,
	readAnnotationItems,
} from "@/lib/pdf/highlight/annotation-store";
import { paperAbsFromWikiTarget } from "@/lib/wiki/annotation-link";

const paper = "/vault/papers/p";
const marks = `${paper}/marks`;

const visualMark = (id: string) => ({
	version: 2,
	kind: "visual",
	id,
	paperPath: "papers/p",
	page: 2,
	rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.1 }],
	comment: "orphan pin",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	agent: {
		agentId: "agent",
		runtimeSessionId: `rt-${id}`,
		messageId: "m1",
		status: "running",
	},
});

const highlightItem = (id: string) => ({
	annotation: {
		id,
		pageIndex: 0,
		type: PdfAnnotationSubtype.HIGHLIGHT,
		rect: { origin: { x: 0, y: 0 }, size: { width: 10, height: 10 } },
		segmentRects: [],
		contents: "saved note",
		custom: { quote: "quoted text" },
	},
});

beforeEach(() => {
	vi.clearAllMocks();
	mocks.files.clear();
	mocks.writes.length = 0;
	mocks.save.mockResolvedValue(true);
	resetPendingVisualTracesForTests();
});

it("reads an orphan running visual mark without failing it on disk", async () => {
	mocks.files.set(`${marks}/v1.json`, JSON.stringify(visualMark("v1")));

	const read = await readPdfVisualTraces(paper);
	expect(read.map((trace) => trace.agent?.status)).toEqual(["running"]);
	expect(mocks.writes).toEqual([]);

	const listed = await listPdfVisualTraces(paper);
	expect(listed.map((trace) => trace.agent?.status)).toEqual(["failed"]);
	expect(mocks.writes).toEqual([`${marks}/v1.json`]);
});

it("reads a legacy annotations copy without migrating it", async () => {
	const legacy = JSON.stringify([highlightItem("h1")]);
	mocks.files.set(`${paper}/annotations.json`, legacy);

	expect(
		(await readAnnotationItems(paper)).map((i) => i.annotation.id),
	).toEqual(["h1"]);
	expect(mocks.writes).toEqual([]);
	expect(mocks.save).not.toHaveBeenCalled();
	expect(mocks.files.has(`${marks}/annotations.json`)).toBe(false);

	expect(
		(await loadAnnotationItems(paper, "/vault")).map((i) => i.annotation.id),
	).toEqual(["h1"]);
	expect(mocks.save).toHaveBeenCalledTimes(1);
});

it("lists and looks up annotations for completion without any vault write", async () => {
	mocks.files.set(
		`${marks}/annotations.json`,
		JSON.stringify([highlightItem("h1")]),
	);
	mocks.files.set(`${marks}/v1.json`, JSON.stringify(visualMark("v1")));

	const summaries = await listPaperAnnotationSummaries(paper);
	expect(summaries.map((row) => row.id)).toEqual(["h1", "v1"]);
	expect(await lookupAnnotationRef(paper, "v1")).toMatchObject({
		kind: "visual",
		id: "v1",
		comment: "orphan pin",
	});
	expect(mocks.writes).toEqual([]);
	expect(mocks.save).not.toHaveBeenCalled();
});

it("finds both mark sources from a bare @id in any note of the paper", async () => {
	mocks.files.set(
		`${marks}/annotations.json`,
		JSON.stringify([highlightItem("h1")]),
	);
	mocks.files.set(`${marks}/v1.json`, JSON.stringify(visualMark("v1")));

	// `[[@id]]` resolves to the note being edited; every document inside the
	// paper folder must reach the same marks/, not just NOTES.md.
	for (const target of [
		"papers/p/NOTES.md",
		"papers/p/PAPER.md",
		"papers/p/draft.md",
		"papers/p/drafts/2026/draft.md",
		"papers/p/paper.pdf",
	]) {
		const paperAbs = paperAbsFromWikiTarget("/vault", target, [paper]);
		expect(paperAbs).toBe(paper);
		expect(await lookupAnnotationRef(paperAbs, "h1")).toMatchObject({
			kind: "highlight",
			id: "h1",
		});
		expect(await lookupAnnotationRef(paperAbs, "v1")).toMatchObject({
			kind: "visual",
			id: "v1",
		});
	}
	expect(mocks.writes).toEqual([]);
});
