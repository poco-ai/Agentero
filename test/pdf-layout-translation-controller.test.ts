import { describe, expect, it, vi } from "vitest";
import type { BackgroundTask } from "@/lib/jobs/background-tasks";
import type { LayoutTranslateSidecar } from "@/lib/pdf/layout/layout-translate";
import { createLayoutTranslationController } from "@/lib/pdf/layout/translation-controller";
import {
	matchesLayoutTask,
	matchesLayoutTranslateTask,
} from "@/lib/pdf/layout/translation-observer";
import {
	executeLayoutTranslationRun,
	snapshotTranslatedLayoutItems,
} from "@/lib/pdf/layout/translation-runner";
import type {
	LayoutTranslateCacheKey,
	LayoutTranslateItem,
	PdfLayoutRegion,
} from "@/lib/pdf/layout/types";

const OPENAI_KEY: LayoutTranslateCacheKey = {
	providerId: "openaiCompatible",
	sourceLang: "en",
	targetLang: "zh-CN",
	serviceKey: "openaiCompatible:https://old.example::gpt-4o",
};

const TENCENT_KEY: LayoutTranslateCacheKey = {
	providerId: "tencenttransmart",
	sourceLang: "en",
	targetLang: "zh-CN",
	serviceKey: "tencenttransmart",
};

function makeRegion(pageIndex: number, id = `r-${pageIndex}`): PdfLayoutRegion {
	return {
		id,
		pageIndex,
		kind: "text",
		label: "text",
		score: 1,
		readingOrder: pageIndex,
		rect: { x: 0, y: 0, w: 100, h: 20 },
		bbox: { x: 0, y: 0, w: 1, h: 1 },
		text: `Source ${pageIndex}`,
	};
}

function makeItem(
	pageIndex: number,
	patch: Partial<LayoutTranslateItem> = {},
): LayoutTranslateItem {
	return {
		...makeRegion(pageIndex, patch.id ?? `r-${pageIndex}`),
		status: "pending",
		...patch,
	};
}

function makeSidecar(
	items: Array<{ id: string; source: string; translated: string }>,
	key: LayoutTranslateCacheKey = OPENAI_KEY,
): LayoutTranslateSidecar {
	return {
		schemaVersion: 2,
		source: {
			mode: "pdf-layout-translate",
			generatedAt: "2026-12-25T00:00:00.000Z",
			providerId: key.providerId,
			sourceLang: key.sourceLang,
			targetLang: key.targetLang,
			serviceKey: key.serviceKey,
			...(key.mixed ? { mixed: true } : {}),
		},
		items: items.map((entry) => ({ ...makeRegion(0, entry.id), ...entry })),
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await Promise.resolve();
	}
}

describe("executeLayoutTranslationRun", () => {
	it("atomically swaps items and sidecar on staged retranslate only after all blocks succeed", async () => {
		const retained = [
			makeItem(0, { status: "done", translated: "Old 0" }),
			makeItem(1, { status: "done", translated: "Old 1" }),
		];
		const runItems = retained.map((it) => ({
			...it,
			status: "pending" as const,
			error: undefined,
		}));
		const persist = vi.fn();
		const flush = vi.fn().mockResolvedValue(undefined);
		const beforeSwap = vi.fn().mockResolvedValue(undefined);
		const progressEvents: unknown[] = [];

		const result = await executeLayoutTranslationRun({
			items: runItems,
			retainedItems: retained,
			previousTranslated: snapshotTranslatedLayoutItems(retained),
			targetCacheKey: TENCENT_KEY,
			retainedCacheKey: OPENAI_KEY,
			stagedRetranslate: true,
			paperAbsPath: "/vault/papers/p1",
			beforeStagedSwap: beforeSwap,
			onProgress: (ev) => progressEvents.push(ev),
			io: {
				persistLayoutTranslateSidecarBestEffort: persist,
				flushLayoutTranslateSidecar: flush,
				runLayoutRegionTranslate: async ({ items, onUpdate }) => {
					const mid = [
						{ ...items[0], status: "done" as const, translated: "New 0" },
						items[1],
					];
					onUpdate(mid);
					const done = items.map((it, idx) => ({
						...it,
						status: "done" as const,
						translated: `New ${idx}`,
					}));
					onUpdate(done);
					return done;
				},
			},
		});

		expect(result.aborted).toBe(false);
		expect(result.rolledBack).toBe(false);
		expect(result.pending).toBe(0);
		expect(result.translated).toBe(2);
		expect(result.settledCacheKey).toEqual(TENCENT_KEY);
		expect(result.items.map((it) => it.translated)).toEqual(["New 0", "New 1"]);
		expect(persist).not.toHaveBeenCalled();
		expect(beforeSwap).toHaveBeenCalledTimes(1);
		expect(flush).toHaveBeenCalledTimes(1);
		expect(flush).toHaveBeenCalledWith(
			"/vault/papers/p1",
			TENCENT_KEY,
			result.items,
			expect.objectContaining({ preserveExisting: false }),
		);
		expect(progressEvents.length).toBe(2);
		expect(progressEvents[0]).toMatchObject({
			kind: "staged",
			cacheKey: OPENAI_KEY,
			items: retained,
		});
	});

	it("rolls back staged retranslate without touching disk sidecar when any block fails", async () => {
		const retained = [
			makeItem(0, { status: "done", translated: "Old 0" }),
			makeItem(1, { status: "done", translated: "Old 1" }),
		];
		const runItems = retained.map((it) => ({
			...it,
			status: "pending" as const,
			error: undefined,
		}));
		const persist = vi.fn();
		const flush = vi.fn().mockResolvedValue(undefined);
		const beforeSwap = vi.fn().mockResolvedValue(undefined);

		const result = await executeLayoutTranslationRun({
			items: runItems,
			retainedItems: retained,
			previousTranslated: snapshotTranslatedLayoutItems(retained),
			targetCacheKey: TENCENT_KEY,
			retainedCacheKey: OPENAI_KEY,
			stagedRetranslate: true,
			paperAbsPath: "/vault/papers/p1",
			beforeStagedSwap: beforeSwap,
			io: {
				persistLayoutTranslateSidecarBestEffort: persist,
				flushLayoutTranslateSidecar: flush,
				runLayoutRegionTranslate: async ({ items, onUpdate }) => {
					const partial = [
						{ ...items[0], status: "done" as const, translated: "New 0" },
						{
							...items[1],
							status: "error" as const,
							translated: undefined,
							error: "rate limited",
						},
					];
					onUpdate(partial);
					return partial;
				},
			},
		});

		expect(result.rolledBack).toBe(true);
		expect(result.hasNew).toBe(false);
		expect(result.pending).toBe(1);
		expect(result.translated).toBe(1);
		expect(result.error).toBeTruthy();
		expect(result.settledCacheKey).toEqual(OPENAI_KEY);
		expect(result.items.map((it) => it.translated)).toEqual(["Old 0", "Old 1"]);
		expect(persist).not.toHaveBeenCalled();
		expect(beforeSwap).not.toHaveBeenCalled();
		expect(flush).not.toHaveBeenCalled();
	});

	it("marks mixed: true only when cross-provider completion translates a new block", async () => {
		const initial = [
			makeItem(0, { status: "done", translated: "OpenAI 0" }),
			makeItem(1, { status: "pending" }),
		];
		const previous = snapshotTranslatedLayoutItems(initial);
		const persist = vi.fn();
		const flush = vi.fn().mockResolvedValue(undefined);

		const result = await executeLayoutTranslationRun({
			items: initial,
			previousTranslated: previous,
			targetCacheKey: TENCENT_KEY,
			retainedCacheKey: OPENAI_KEY,
			crossProviderComplete: true,
			paperAbsPath: "/vault/papers/p1",
			writeOptions: { preserveExisting: true },
			io: {
				persistLayoutTranslateSidecarBestEffort: persist,
				flushLayoutTranslateSidecar: flush,
				runLayoutRegionTranslate: async ({ items, onUpdate }) => {
					// First update: still running (no new block beyond retained yet)
					onUpdate([items[0], { ...items[1], status: "running" as const }]);
					// Second update: missing block completes
					const done = [
						items[0],
						{ ...items[1], status: "done" as const, translated: "Tencent 1" },
					];
					onUpdate(done);
					return done;
				},
			},
		});

		expect(result.hasNew).toBe(true);
		expect(result.settledCacheKey).toEqual({ ...TENCENT_KEY, mixed: true });
		// Incremental persist gated out the first tick (no new blocks) and persisted only the second
		expect(persist).toHaveBeenCalledTimes(1);
		expect(persist).toHaveBeenCalledWith(
			"/vault/papers/p1",
			expect.objectContaining({ providerId: "tencenttransmart", mixed: true }),
			expect.any(Array),
			expect.objectContaining({ preserveExisting: true }),
		);
		expect(flush).toHaveBeenCalledTimes(1);
		expect(flush).toHaveBeenCalledWith(
			"/vault/papers/p1",
			expect.objectContaining({ providerId: "tencenttransmart", mixed: true }),
			expect.any(Array),
			expect.objectContaining({ preserveExisting: true }),
		);
	});

	it("preserves original provenance and skips writes when cross-provider delta is zero", async () => {
		const initial = [
			makeItem(0, { status: "done", translated: "OpenAI 0" }),
			makeItem(1, { status: "pending" }),
		];
		const previous = snapshotTranslatedLayoutItems(initial);
		const persist = vi.fn();
		const flush = vi.fn().mockResolvedValue(undefined);

		const result = await executeLayoutTranslationRun({
			items: initial,
			previousTranslated: previous,
			targetCacheKey: TENCENT_KEY,
			retainedCacheKey: OPENAI_KEY,
			crossProviderComplete: true,
			paperAbsPath: "/vault/papers/p1",
			io: {
				persistLayoutTranslateSidecarBestEffort: persist,
				flushLayoutTranslateSidecar: flush,
				runLayoutRegionTranslate: async ({ items, onUpdate }) => {
					const failed = [
						items[0],
						{ ...items[1], status: "error" as const, error: "503" },
					];
					onUpdate(failed);
					return failed;
				},
			},
		});

		expect(result.hasNew).toBe(false);
		expect(result.settledCacheKey).toEqual(OPENAI_KEY);
		expect(result.settledCacheKey.mixed).toBeUndefined();
		expect(persist).not.toHaveBeenCalled();
		expect(flush).not.toHaveBeenCalled();
	});
});

describe("LayoutTranslationController (headless zustand/vanilla)", () => {
	it("handles staged retranslate swap & rollback without React", async () => {
		const regions = [makeRegion(0), makeRegion(1)];
		const persist = vi.fn();
		const flush = vi.fn().mockResolvedValue(undefined);
		let failSecondBlock = true;

		const controller = createLayoutTranslationController(
			{
				docId: "doc-1",
				layoutRawRegions: regions,
				translationPane: false,
				paperAbsPath: "/vault/papers/p1",
				paperRelPath: null,
				paperKey: "papers/p1",
				vaultPath: null,
				parsePendingForPaper: false,
				prepareReflow: async (items) => items,
				cancelReflowBuild: vi.fn(),
				t: (key) => key,
			},
			{
				currentCacheKey: () => TENCENT_KEY,
				readSidecar: async () =>
					makeSidecar(
						[
							{ id: "r-0", source: "Source 0", translated: "OpenAI 0" },
							{ id: "r-1", source: "Source 1", translated: "OpenAI 1" },
						],
						OPENAI_KEY,
					),
				captureTarget: async () => undefined,
				persistLayoutTranslateSidecarBestEffort: persist,
				flushLayoutTranslateSidecar: flush,
				runLayoutRegionTranslate: async ({ items, onUpdate }) => {
					const next = items.map((it, idx) =>
						failSecondBlock && idx === 1
							? { ...it, status: "error" as const, error: "timeout" }
							: {
									...it,
									status: "done" as const,
									translated: `Tencent ${idx}`,
								},
					);
					onUpdate(next);
					return next;
				},
			},
		);

		// 1. Hydrate existing OpenAI cache
		controller.ensure();
		await flushMicrotasks();
		expect(controller.store.getState().job.status).toBe("done");
		expect(controller.store.getState().job.cacheKey).toEqual(OPENAI_KEY);
		expect(
			controller.store.getState().job.items.map((it) => it.translated),
		).toEqual(["OpenAI 0", "OpenAI 1"]);

		// 2. Staged retranslate fails block 1 -> rolls back to OpenAI items & key, no sidecar write
		controller.retranslateAll();
		await flushMicrotasks();
		expect(controller.store.getState().job.retranslating).toBe(false);
		expect(controller.store.getState().job.cacheKey).toEqual(OPENAI_KEY);
		expect(controller.store.getState().job.partialCompletionFailed).toBe(true);
		expect(controller.store.getState().failure).toBeTruthy();
		expect(
			controller.store.getState().job.items.map((it) => it.translated),
		).toEqual(["OpenAI 0", "OpenAI 1"]);
		expect(persist).not.toHaveBeenCalled();
		expect(flush).not.toHaveBeenCalled();

		// 3. Staged retranslate succeeds on all blocks -> atomic swap & single flush
		failSecondBlock = false;
		controller.retranslateAll();
		await flushMicrotasks();
		expect(controller.store.getState().job.status).toBe("done");
		expect(controller.store.getState().job.retranslating).toBe(false);
		expect(controller.store.getState().job.cacheKey).toEqual(TENCENT_KEY);
		expect(controller.store.getState().failure).toBeNull();
		expect(
			controller.store.getState().job.items.map((it) => it.translated),
		).toEqual(["Tencent 0", "Tencent 1"]);
		expect(persist).not.toHaveBeenCalled();
		expect(flush).toHaveBeenCalledTimes(1);
		expect(flush).toHaveBeenCalledWith(
			"/vault/papers/p1",
			TENCENT_KEY,
			expect.any(Array),
			expect.objectContaining({ preserveExisting: false }),
		);
	});

	it("handles cross-provider completion delta gating and mixed provenance", async () => {
		const regions = [makeRegion(0), makeRegion(1)];
		const flush = vi.fn().mockResolvedValue(undefined);
		let shouldFailMissing = true;

		const controller = createLayoutTranslationController(
			{
				docId: "doc-2",
				layoutRawRegions: regions,
				translationPane: false,
				paperAbsPath: "/vault/papers/p2",
				paperRelPath: null,
				paperKey: "papers/p2",
				vaultPath: null,
				parsePendingForPaper: false,
				prepareReflow: async (items) => items,
				cancelReflowBuild: vi.fn(),
				t: (key) => key,
			},
			{
				currentCacheKey: () => TENCENT_KEY,
				readSidecar: async () =>
					makeSidecar(
						[{ id: "r-0", source: "Source 0", translated: "OpenAI 0" }],
						OPENAI_KEY,
					),
				captureTarget: async () => undefined,
				persistLayoutTranslateSidecarBestEffort: vi.fn(),
				flushLayoutTranslateSidecar: flush,
				runLayoutRegionTranslate: async ({ items, onUpdate }) => {
					const next = items.map((it) =>
						it.translated?.trim()
							? it
							: shouldFailMissing
								? { ...it, status: "error" as const, error: "503" }
								: { ...it, status: "done" as const, translated: "Tencent 1" },
					);
					onUpdate(next);
					return next;
				},
			},
		);

		controller.ensure();
		await flushMicrotasks();
		expect(controller.store.getState().job.status).toBe("partial");
		expect(controller.store.getState().job.cacheKey).toEqual(OPENAI_KEY);

		// Missing block fails -> delta is 0 -> provenance stays OPENAI_KEY, no flush
		controller.completeMissing();
		await flushMicrotasks();
		expect(controller.store.getState().job.cacheKey).toEqual(OPENAI_KEY);
		expect(controller.store.getState().job.cacheKey?.mixed).toBeUndefined();
		expect(flush).not.toHaveBeenCalled();

		// Missing block succeeds -> delta > 0 -> provenance becomes TENCENT_KEY + mixed: true
		shouldFailMissing = false;
		controller.completeMissing();
		await flushMicrotasks();
		expect(controller.store.getState().job.status).toBe("done");
		expect(controller.store.getState().job.cacheKey).toEqual({
			...TENCENT_KEY,
			mixed: true,
		});
		expect(flush).toHaveBeenCalledTimes(1);
		expect(flush).toHaveBeenCalledWith(
			"/vault/papers/p2",
			expect.objectContaining({ providerId: "tencenttransmart", mixed: true }),
			expect.any(Array),
			expect.objectContaining({ preserveExisting: true }),
		);
	});

	it("ratchets progressFloor monotonically without render mutations and resets on document change", () => {
		const controller = createLayoutTranslationController({
			docId: "doc-3",
			layoutRawRegions: [],
			translationPane: false,
			parsePendingForPaper: false,
			prepareReflow: async (items) => items,
			cancelReflowBuild: vi.fn(),
			t: (key) => key,
		});

		expect(controller.store.getState().progressFloor).toBe(0);
		controller.recordProgressFloor(0.42);
		expect(controller.store.getState().progressFloor).toBe(0.42);
		controller.recordProgressFloor(0.25);
		expect(controller.store.getState().progressFloor).toBe(0.42);
		controller.recordProgressFloor(0.85);
		expect(controller.store.getState().progressFloor).toBe(0.85);
		controller.resetForDocument("doc-4");
		expect(controller.store.getState().progressFloor).toBe(0);
	});
});

describe("multi-vault task isolation", () => {
	const makeTask = (overrides: Partial<BackgroundTask>): BackgroundTask => ({
		id: "job-1",
		kind: "layoutTranslate",
		title: "Translate",
		status: "running",
		paperPath: "papers/attention",
		startedAt: 0,
		jobScope: {
			vaultId: "vault-a",
			vaultPath: "/vaults/alpha",
		},
		...overrides,
	});

	it("matches layoutTranslate tasks only within the same vault", () => {
		const taskInAlpha = makeTask({});
		expect(
			matchesLayoutTranslateTask(
				taskInAlpha,
				"/vaults/alpha",
				"papers/attention",
			),
		).toBe(true);
		expect(
			matchesLayoutTranslateTask(
				taskInAlpha,
				"/vaults/beta",
				"papers/attention",
			),
		).toBe(false);
		expect(
			matchesLayoutTranslateTask(taskInAlpha, "/vaults/alpha", "papers/other"),
		).toBe(false);
	});

	it("does not cross-match layoutAnalyze and layoutTranslate kinds", () => {
		const translateTask = makeTask({ kind: "layoutTranslate" });
		const analyzeTask = makeTask({ kind: "layoutAnalyze" });
		expect(
			matchesLayoutTask(translateTask, "/vaults/alpha", "papers/attention"),
		).toBe(false);
		expect(
			matchesLayoutTranslateTask(
				analyzeTask,
				"/vaults/alpha",
				"papers/attention",
			),
		).toBe(false);
		expect(
			matchesLayoutTask(analyzeTask, "/vaults/alpha", "papers/attention"),
		).toBe(true);
	});

	it("matches legacy tasks without jobScope by relative paper path", () => {
		const unscoped = makeTask({ jobScope: undefined });
		expect(
			matchesLayoutTranslateTask(unscoped, "/vaults/alpha", "papers/attention"),
		).toBe(true);
	});
});
