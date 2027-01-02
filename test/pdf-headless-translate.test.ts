import { beforeEach, expect, it, vi } from "vitest";
import { translatePaperLayoutHeadless } from "@/lib/pdf/layout/headless-translate";
import type { LayoutTranslateItem } from "@/lib/pdf/layout/types";

const mocks = vi.hoisted(() => ({
	sidecar: null as unknown,
	run: vi.fn(),
	flush: vi.fn(),
	progress: vi.fn(),
	open: vi.fn(),
	close: vi.fn(),
	layoutCompleteness: null as unknown,
}));
vi.mock("@/lib/jobs/tasks", () => ({
	registerTaskHandler: vi.fn(),
	throwIfTaskCancelled: vi.fn(),
}));
vi.mock("@/lib/pdf/engine", () => ({
	createPdfEngine: async () => ({
		openDocumentBuffer: () => ({ toPromise: mocks.open }),
		closeDocument: () => ({ toPromise: mocks.close }),
	}),
	disposePdfEngine: vi.fn(),
}));
vi.mock("@/lib/pdf/layout/headless-analyze", () => ({
	analyzePaperLayoutHeadless: vi.fn(),
}));
vi.mock("@/lib/paper/media", () => ({
	findCanonicalPaperPdfPath: async () => "/vault/papers/a/a.pdf",
	localFileToArrayBuffer: async () => new ArrayBuffer(1),
}));
vi.mock("@/lib/pdf/layout/io", async (importOriginal) => {
	const io = await importOriginal<typeof import("@/lib/pdf/layout/io")>();
	return {
		...io,
		readLayoutSidecar: async () => ({
			source: {
				completeness: mocks.layoutCompleteness,
				textOrderVersion: io.LAYOUT_TEXT_ORDER_VERSION,
			},
			regions: [0, 1].map((pageIndex) => ({
				id: `p${pageIndex}`,
				kind: "text",
				label: "text",
				score: 1,
				pageIndex,
				readingOrder: pageIndex,
				text: `Source ${pageIndex}`,
				bbox: { x: 0, y: 0, w: 1, h: 1 },
				rect: { x: 0, y: 0, w: 100, h: 100 },
			})),
		}),
	};
});
vi.mock("@/lib/settings", () => ({
	loadSettings: () => ({
		translate: {
			provider: "tencenttransmart",
			sourceLang: "en",
			targetLang: "zh-CN",
			providerConfigs: {},
			customPrompt: "",
			customSystem: "",
			customUser: "",
			cacheReflowIr: false,
			cacheReflowFinal: false,
		},
	}),
}));
vi.mock("@/lib/vault", () => ({
	joinVaultPath: (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@/lib/pdf/reflow/service", () => ({
	prepareReflowItems: async (
		_engine: unknown,
		_doc: unknown,
		items: LayoutTranslateItem[],
	) => items,
}));
vi.mock("@/lib/pdf/reflow/cache", () => ({ createReflowIrCache: () => ({}) }));
vi.mock("@/lib/pdf/layout/layout-translate", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@/lib/pdf/layout/layout-translate")
	>()),
	readLayoutTranslateSidecar: async () => mocks.sidecar,
	flushLayoutTranslateSidecar: mocks.flush,
	persistLayoutTranslateSidecarBestEffort: mocks.progress,
	runLayoutRegionTranslate: mocks.run,
}));
const request = (patch = {}) => ({
	paperAbsPath: "/vault/papers/a",
	paperKey: "papers/a",
	vaultPath: "/vault",
	jobId: "test",
	report: vi.fn(),
	...patch,
});
const cached = (
	pages: number[],
	sourcePatch: Record<string, unknown> = {},
) => ({
	source: {
		mode: "pdf-layout-translate",
		generatedAt: "2026-12-25T00:00:00.000Z",
		providerId: "tencenttransmart",
		sourceLang: "en",
		targetLang: "zh-CN",
		serviceKey: "tencenttransmart",
		...sourcePatch,
	},
	items: pages.map((page) => ({
		id: `p${page}`,
		source: `Source ${page}`,
		translated: `Cached ${page}`,
	})),
});
beforeEach(() => {
	mocks.sidecar = null;
	mocks.layoutCompleteness = {
		pageCount: 2,
		processedPages: [0, 1],
		textLayerComplete: true,
		pageStats: [0, 1].map((pageIndex) => ({
			pageIndex,
			regionCount: 1,
			textChars: 100,
			translatableRegionCount: 1,
		})),
		warnings: [],
		contentRepairAttempted: true,
	};
	mocks.open.mockReset().mockResolvedValue({ id: "doc", pageCount: 2 });
	mocks.close.mockReset().mockResolvedValue(undefined);
	mocks.flush.mockReset().mockResolvedValue(undefined);
	mocks.progress.mockReset();
	mocks.run.mockReset().mockImplementation(async ({ items, onUpdate }) => {
		const final = items.map((item: LayoutTranslateItem) =>
			item.status === "done"
				? item
				: { ...item, status: "done", translated: "New" },
		);
		onUpdate(final);
		return final;
	});
});

it("continues only missing blocks and publishes existing translations before requesting", async () => {
	mocks.sidecar = cached([0]);
	const onItems = vi.fn();
	const result = await translatePaperLayoutHeadless(request({ onItems }));
	expect(onItems.mock.calls[0][1][0].translated).toBe("Cached 0");
	expect(
		mocks.run.mock.calls[0][0].items.map(
			(item: LayoutTranslateItem) => item.status,
		),
	).toEqual(["done", "pending"]);
	expect(result.pending).toBe(0);
	expect(mocks.flush).toHaveBeenCalledWith(
		"/vault/papers/a",
		expect.anything(),
		expect.arrayContaining([
			expect.objectContaining({ translated: "Cached 0" }),
		]),
		{ preserveExisting: true },
	);
});

it("refuses to translate from a structurally incomplete layout", async () => {
	mocks.layoutCompleteness = {
		...(mocks.layoutCompleteness as object),
		textLayerComplete: false,
	};
	await expect(translatePaperLayoutHeadless(request())).rejects.toThrow(
		"Layout analysis is incomplete",
	);
	expect(mocks.run).not.toHaveBeenCalled();
});

it("passes content-gap warnings to the shared viewer snapshot", async () => {
	mocks.layoutCompleteness = {
		...(mocks.layoutCompleteness as object),
		warnings: [{ code: "content-gap", pages: [1] }],
	};
	const onItems = vi.fn();
	await translatePaperLayoutHeadless(request({ onItems }));
	expect(onItems.mock.calls[0][2]).toEqual({
		warnings: [{ code: "content-gap", pages: [1] }],
		pageCount: 2,
	});
});

it("publishes a complete cache without requesting translations or rewriting it", async () => {
	mocks.sidecar = cached([0, 1]);
	const onItems = vi.fn();
	const result = await translatePaperLayoutHeadless(request({ onItems }));
	expect(result.skipped).toBe(true);
	expect(onItems.mock.calls[0][1]).toHaveLength(2);
	expect(mocks.run).not.toHaveBeenCalled();
	expect(mocks.flush).not.toHaveBeenCalled();
	expect(mocks.close).toHaveBeenCalledTimes(1);
});

it("publishes a different-provider same-language cache without requesting or rewriting it", async () => {
	mocks.sidecar = cached([0], {
		providerId: "openaiCompatible",
		serviceKey: "openaiCompatible:https://old.example::old-model",
	});
	const onItems = vi.fn();
	const result = await translatePaperLayoutHeadless(request({ onItems }));
	expect(result.skipped).toBe(true);
	expect(result.reason).toBe("different provider cache");
	expect(onItems).toHaveBeenCalledTimes(1);
	expect(onItems.mock.calls[0][0]).toMatchObject({
		providerId: "openaiCompatible",
		serviceKey: "openaiCompatible:https://old.example::old-model",
	});
	expect(onItems.mock.calls[0][1][0].translated).toBe("Cached 0");
	expect(mocks.run).not.toHaveBeenCalled();
	expect(mocks.flush).not.toHaveBeenCalled();
	expect(mocks.progress).not.toHaveBeenCalled();
});

it("an explicit retranslation keeps prior text and disk sidecar untouched when a block fails", async () => {
	mocks.sidecar = cached([0, 1], {
		providerId: "openaiCompatible",
		serviceKey: "openaiCompatible:old",
	});
	const onItems = vi.fn();
	mocks.run.mockImplementation(async ({ items, onUpdate }) => {
		const next = items.map((item: LayoutTranslateItem, idx: number) => ({
			...item,
			status: idx === 0 ? "done" : "error",
			translated: idx === 0 ? "New 0" : undefined,
			error: idx === 0 ? undefined : "failed",
		}));
		onUpdate(next);
		return next;
	});
	const result = await translatePaperLayoutHeadless(
		request({ force: true, onItems }),
	);
	expect(
		mocks.run.mock.calls[0][0].items.every(
			(item: LayoutTranslateItem) => item.status === "pending",
		),
	).toBe(true);
	expect(mocks.progress).not.toHaveBeenCalled();
	expect(mocks.flush).not.toHaveBeenCalled();
	expect(result.pending).toBe(1);
	expect(result.translated).toBe(1);
	expect(result.error).toBeTruthy();
	// Retained items stayed visible with the old key throughout and after failure.
	expect(
		onItems.mock.calls.every(
			(call) =>
				call[0].providerId === "openaiCompatible" &&
				call[1][0].translated === "Cached 0",
		),
	).toBe(true);
	expect(onItems.mock.calls[0][3]?.retranslating).toBe(true);
	expect(onItems.mock.calls.at(-1)?.[3]?.retranslating).toBe(false);
});

it("an explicit retranslation atomically swaps items and sidecar only after all blocks succeed", async () => {
	mocks.sidecar = cached([0, 1], {
		providerId: "openaiCompatible",
		serviceKey: "openaiCompatible:old",
	});
	const onItems = vi.fn();
	const result = await translatePaperLayoutHeadless(
		request({ force: true, onItems }),
	);
	expect(result.error).toBeUndefined();
	expect(result.pending).toBe(0);
	expect(result.translated).toBe(2);
	expect(mocks.progress).not.toHaveBeenCalled();
	expect(mocks.flush).toHaveBeenCalledTimes(1);
	expect(mocks.flush).toHaveBeenCalledWith(
		"/vault/papers/a",
		expect.objectContaining({ providerId: "tencenttransmart" }),
		expect.arrayContaining([expect.objectContaining({ translated: "New" })]),
		expect.objectContaining({ preserveExisting: false }),
	);
	// Every emission before completion kept the old translation and key.
	for (const call of onItems.mock.calls.slice(0, -1)) {
		expect(call[0].providerId).toBe("openaiCompatible");
		expect(call[1][0].translated).toBe("Cached 0");
		expect(call[3]?.retranslating).toBe(true);
	}
	const finalCall = onItems.mock.calls.at(-1);
	expect(finalCall?.[0].providerId).toBe("tencenttransmart");
	expect(finalCall?.[0].mixed).toBeUndefined();
	expect(finalCall?.[1][0].translated).toBe("New");
	expect(finalCall?.[3]?.retranslating).toBe(false);
});

it("completes only missing blocks across providers when purpose is complete and marks mixed", async () => {
	mocks.sidecar = cached([0], {
		providerId: "openaiCompatible",
		serviceKey: "openaiCompatible:old",
	});
	const onItems = vi.fn();
	const result = await translatePaperLayoutHeadless(
		request({ purpose: "complete", onItems }),
	);
	expect(result.skipped).toBe(false);
	expect(result.pending).toBe(0);
	expect(result.translated).toBe(2);
	expect(
		mocks.run.mock.calls[0][0].items.map(
			(item: LayoutTranslateItem) => item.status,
		),
	).toEqual(["done", "pending"]);
	expect(onItems.mock.calls[0][0]).toMatchObject({
		providerId: "openaiCompatible",
		serviceKey: "openaiCompatible:old",
	});
	expect(onItems.mock.calls.at(-1)?.[0]).toMatchObject({
		providerId: "tencenttransmart",
		mixed: true,
	});
	expect(mocks.flush).toHaveBeenCalledWith(
		"/vault/papers/a",
		expect.objectContaining({
			providerId: "tencenttransmart",
			mixed: true,
		}),
		expect.arrayContaining([
			expect.objectContaining({ id: "p0", translated: "Cached 0" }),
			expect.objectContaining({ id: "p1", translated: "New" }),
		]),
		expect.objectContaining({ preserveExisting: true }),
	);
});

it("keeps original provider provenance untouched when cross-provider completion fails on every missing block", async () => {
	mocks.sidecar = cached([0], {
		providerId: "openaiCompatible",
		serviceKey: "openaiCompatible:old",
	});
	mocks.run.mockImplementation(async ({ items, onUpdate }) => {
		const next = items.map((item: LayoutTranslateItem) =>
			item.status === "done"
				? item
				: { ...item, status: "error", error: "provider down" },
		);
		onUpdate(next);
		return next;
	});
	const onItems = vi.fn();
	const result = await translatePaperLayoutHeadless(
		request({ purpose: "complete", onItems }),
	);
	expect(result.pending).toBe(1);
	expect(result.translated).toBe(1);
	expect(mocks.progress).not.toHaveBeenCalled();
	expect(mocks.flush).not.toHaveBeenCalled();
	expect(onItems.mock.calls.at(-1)?.[0]).toMatchObject({
		providerId: "openaiCompatible",
		serviceKey: "openaiCompatible:old",
	});
	expect(onItems.mock.calls.at(-1)?.[0].mixed).toBeUndefined();
});

it("replaces an unmatched stale-provider sidecar without preserveExisting when no prior blocks match", async () => {
	mocks.sidecar = {
		source: {
			mode: "pdf-layout-translate",
			generatedAt: "2026-12-25T00:00:00.000Z",
			providerId: "openaiCompatible",
			sourceLang: "en",
			targetLang: "zh-CN",
			serviceKey: "openaiCompatible:old",
			mixed: true,
		},
		items: [
			{
				id: "orphan-old-region",
				source: "Old Source",
				translated: "Old Translated",
			},
		],
	};
	const onItems = vi.fn();
	const result = await translatePaperLayoutHeadless(
		request({ force: false, onItems }),
	);
	expect(result.skipped).toBe(false);
	expect(result.pending).toBe(0);
	expect(mocks.progress).toHaveBeenCalledWith(
		"/vault/papers/a",
		expect.objectContaining({ providerId: "tencenttransmart" }),
		expect.anything(),
		expect.objectContaining({ preserveExisting: false }),
	);
	expect(mocks.flush).toHaveBeenCalledWith(
		"/vault/papers/a",
		expect.objectContaining({ providerId: "tencenttransmart" }),
		expect.anything(),
		expect.objectContaining({ preserveExisting: false }),
	);
	expect(mocks.flush.mock.calls[0]?.[1]?.mixed).toBeUndefined();
});
