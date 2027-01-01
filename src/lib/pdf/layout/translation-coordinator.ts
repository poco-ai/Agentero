/**
 * Pure non-React coordinator helpers for PDF layout translation:
 * job state transitions, cache hydration/reconciliation, retry-selection,
 * wire metadata parsing, publish coalescing, and toolbar view-model derivation.
 */

import type { JobSnapshot } from "@/generated/bindings";
import i18n from "@/i18n";
import { matchesVault, sameRelPaperPath } from "@/lib/core/path";
import {
	activeJobs,
	initialActiveJobs,
	subscribeJobs,
} from "@/lib/jobs/job-store";
import { cancelTask } from "@/lib/jobs/tasks";
import {
	buildLayoutDocumentResult,
	countPendingLayoutTranslateItems,
	formatLayoutPageRanges,
	hasPendingLayoutTranslateItems,
	hydrateLayoutTranslateItems,
	type LayoutCompletenessWarning,
	type LayoutTranslateCacheKey,
	type LayoutTranslateItem,
	layoutSidecarBlocksAnalysis,
	layoutTranslatePendingPageRange,
	layoutTranslateSidecarCacheKey,
	listTranslatableLayoutRegions,
	mergeCaptionsIntoHosts,
	type PdfLayoutRegion,
	readLayoutSidecar,
	readLayoutTranslateSidecar,
	sameLayoutTranslateCacheKey,
	setLayoutDocumentResult,
	toLayoutTranslateItems,
} from "@/lib/pdf/layout";
import {
	EMPTY_LAYOUT_TRANSLATE_JOB,
	type LayoutTranslateJobState,
} from "@/lib/pdf/layout/comparison-translations-store";
import { layoutSidecarNeedsTextLayer } from "@/lib/pdf/layout/io";
import {
	type LayoutTranslatePageState,
	layoutTranslateDisplayRatio,
	layoutTranslatePageProgress,
	layoutTranslatePageStates,
	layoutTranslatePagesAwaitingPreview,
} from "@/lib/pdf/layout/layout-translate-progress";
import type {
	TranslationSnapshot,
	TranslationWireMeta,
} from "@/lib/pdf/layout/translation-job";

/** What a queued job should start once layout regions land. */
export type LayoutTranslateWaitTarget =
	| { mode: "document" }
	| { mode: "page"; pageIndex: number };

export type TranslatedSnapshot = {
	translated: string;
	sentences?: LayoutTranslateItem["sentences"];
	terminologyRevision?: string;
};

export type InitialRun = {
	previous: LayoutTranslateItem[];
} & (
	| { mode: "document"; completePending: boolean }
	| { mode: "page"; pageIndex: number; documentIds: string[] }
);

export type RetryRun = {
	mode: "retry";
	snapshot: ReadonlyMap<string, TranslatedSnapshot>;
	/**
	 * Keep existing displayed items and disk sidecar untouched until every block
	 * succeeds, then replace both atomically.
	 */
	staged?: boolean;
	/** Preserve existing same-language blocks on disk (used by pending completion). */
	preserveExisting?: boolean;
	/**
	 * Original cache key retained if a cross-provider completion translates no
	 * new blocks, keeping sidecar provenance untouched.
	 */
	retainedCacheKey?: LayoutTranslateCacheKey;
};

export function layoutTranslateJobPatch(
	patch: Partial<LayoutTranslateJobState>,
): LayoutTranslateJobState {
	return { ...EMPTY_LAYOUT_TRANSLATE_JOB, ...patch };
}

/** Same provider / languages / service config: in-memory blocks are reusable. */
export function sameLayoutTranslateCacheIdentity(
	a: LayoutTranslateCacheKey | null,
	b: LayoutTranslateCacheKey,
): boolean {
	return (
		a !== null &&
		!a.mixed &&
		!b.mixed &&
		a.providerId === b.providerId &&
		a.sourceLang === b.sourceLang &&
		a.targetLang === b.targetLang &&
		a.serviceKey === b.serviceKey
	);
}

export function layoutTranslateScopeIds(
	items: readonly LayoutTranslateItem[],
	onlyPending: boolean,
): string[] {
	return items
		.filter((item) => !onlyPending || !item.translated?.trim())
		.map((item) => item.id);
}

export function mergeTranslatePageItems(
	items: readonly LayoutTranslateItem[],
	pageIndex: number,
	pageItems: readonly LayoutTranslateItem[],
): LayoutTranslateItem[] {
	return [
		...items.filter((it) => it.pageIndex !== pageIndex),
		...pageItems,
	].sort(
		(a, b) =>
			a.pageIndex - b.pageIndex ||
			a.readingOrder - b.readingOrder ||
			a.bbox.y - b.bbox.y ||
			a.bbox.x - b.bbox.x,
	);
}

/** Keep successful blocks when retrying a partial job, even before cache debounce flushes. */
export function reuseCompletedTranslateItems(
	pending: readonly LayoutTranslateItem[],
	current: readonly LayoutTranslateItem[],
): LayoutTranslateItem[] {
	const byId = new Map(current.map((item) => [item.id, item]));
	return pending.map((item) => {
		const previous = byId.get(item.id);
		if (
			previous?.source === item.source &&
			previous.status === "done" &&
			previous.translated?.trim()
		) {
			return {
				...item,
				status: "done" as const,
				translated: previous.translated.trim(),
				sentences: previous.sentences,
				terminologyRevision: previous.terminologyRevision,
				error: undefined,
			};
		}
		return { ...item };
	});
}

/** Release interrupted blocks immediately; a cancelled runner may settle much later. */
export function resetRunningTranslateItems(
	items: readonly LayoutTranslateItem[],
): LayoutTranslateItem[] {
	return items.map((item) =>
		item.status === "running" ? { ...item, status: "pending" } : item,
	);
}

/** Remember successful translations before a run that may clear them. */
export function snapshotTranslatedItems(
	items: readonly LayoutTranslateItem[],
): Map<string, TranslatedSnapshot> {
	const snapshot = new Map<string, TranslatedSnapshot>();
	for (const item of items) {
		if (!item.translated?.trim()) continue;
		snapshot.set(item.id, {
			translated: item.translated,
			sentences: item.sentences,
			terminologyRevision: item.terminologyRevision,
		});
	}
	return snapshot;
}

/**
 * A failed batch clears the block's translation. Put the pre-run translation
 * back so retranslate failures never erase an existing cache.
 */
export function restoreTranslatedItems(
	items: readonly LayoutTranslateItem[],
	snapshot: ReadonlyMap<string, TranslatedSnapshot>,
): LayoutTranslateItem[] {
	if (snapshot.size === 0) return items.map((item) => ({ ...item }));
	return items.map((item) => {
		if (item.translated?.trim()) return { ...item };
		const previous = snapshot.get(item.id);
		if (!previous) return { ...item };
		return {
			...item,
			status: "done" as const,
			translated: previous.translated,
			sentences: previous.sentences,
			terminologyRevision: previous.terminologyRevision,
			error: undefined,
		};
	});
}

/** A page refresh replaces only its own blocks, but status describes the whole visible job. */
export function withPageItems(
	job: LayoutTranslateJobState,
	page: number,
	next: LayoutTranslateItem[],
	running: boolean,
): LayoutTranslateJobState {
	const items = mergeTranslatePageItems(job.items, page, next);
	return {
		...job,
		items,
		status: running
			? "running"
			: hasPendingLayoutTranslateItems(items)
				? "partial"
				: "done",
	};
}

export function settleRetry(
	job: LayoutTranslateJobState,
	items: LayoutTranslateItem[],
	failed: boolean,
): LayoutTranslateJobState {
	const gaps = countPendingLayoutTranslateItems(items) > 0;
	return {
		...job,
		items,
		status: gaps || (failed && job.runScope === "pending") ? "partial" : "done",
		partialCompletionFailed: gaps,
	};
}

/**
 * A translation job for this paper is already running or queued (e.g. 重译整篇
 * started from 译文, or another window). The 对照 pane must follow it instead
 * of stopping at its cached sidecar: the reader toolbar no longer shows a
 * second meter there, so an unfollowed job would run unseen and unstoppable.
 */
function paperTranslationJobs(
	jobs: JobSnapshot[],
	vaultPath: string | null | undefined,
	paperRelPath: string | null | undefined,
) {
	if (!vaultPath || !paperRelPath) return [];
	return jobs.filter(
		(job) =>
			job.kind === "layoutTranslate" &&
			(job.state === "running" || job.state === "queued") &&
			matchesVault(vaultPath, job.vaultId, job.vaultPath) &&
			sameRelPaperPath(job.paperPath, paperRelPath),
	);
}

async function hasLiveLayoutTranslateJob(
	vaultPath: string | null | undefined,
	paperRelPath: string | null | undefined,
): Promise<boolean> {
	// Document windows observe JobCenter without mounting the task panel.
	const release = subscribeJobs(() => {});
	try {
		const jobs = await initialActiveJobs().catch(() => activeJobs());
		return paperTranslationJobs(jobs, vaultPath, paperRelPath).length > 0;
	} finally {
		release();
	}
}

/** Cancel all running or queued `layoutTranslate` Host tasks for this paper. */
export function cancelPaperLayoutTranslateTasks(
	vaultPath: string | null | undefined,
	paperRelPath: string | null | undefined,
): void {
	for (const job of paperTranslationJobs(activeJobs(), vaultPath, paperRelPath))
		cancelTask(job.id);
}

export function readCompactTranslationWireMeta(
	job: JobSnapshot,
): TranslationWireMeta | null {
	const wire = (
		job.params as { layoutTranslate?: Record<string, unknown> } | null
	)?.layoutTranslate;
	if (
		!wire ||
		typeof wire !== "object" ||
		typeof wire.revision !== "number" ||
		!wire.cacheKey ||
		typeof wire.cacheKey !== "object"
	) {
		return null;
	}
	const cacheKey = wire.cacheKey as LayoutTranslateCacheKey;
	return {
		cacheKey,
		revision: wire.revision,
		completedCount:
			typeof wire.completedCount === "number" ? wire.completedCount : 0,
		totalCount: typeof wire.totalCount === "number" ? wire.totalCount : 0,
		targetLang:
			typeof wire.targetLang === "string"
				? wire.targetLang
				: cacheKey.targetLang,
		fromCache: typeof wire.fromCache === "boolean" ? wire.fromCache : undefined,
		cacheOnly: typeof wire.cacheOnly === "boolean" ? wire.cacheOnly : undefined,
		layoutWarnings: Array.isArray(wire.layoutWarnings)
			? (wire.layoutWarnings as LayoutCompletenessWarning[])
			: undefined,
		layoutPageCount:
			typeof wire.layoutPageCount === "number" || wire.layoutPageCount === null
				? (wire.layoutPageCount as number | null)
				: undefined,
		retranslating:
			typeof wire.retranslating === "boolean" ? wire.retranslating : undefined,
		retranslateProgress:
			typeof wire.retranslateProgress === "number" ||
			wire.retranslateProgress === null
				? (wire.retranslateProgress as number | null)
				: undefined,
		retranslatePages:
			wire.retranslatePages &&
			typeof wire.retranslatePages === "object" &&
			"done" in wire.retranslatePages &&
			"total" in wire.retranslatePages &&
			typeof wire.retranslatePages.done === "number" &&
			typeof wire.retranslatePages.total === "number"
				? {
						done: wire.retranslatePages.done,
						total: wire.retranslatePages.total,
					}
				: wire.retranslatePages === null
					? null
					: undefined,
	};
}

/** One items state update per frame while batches stream in. */
const LAYOUT_TRANSLATE_PUBLISH_COALESCE_MS = 100;

type CancelScheduled = () => void;
/**
 * Batches settle from network callbacks; publishes landing in the same frame
 * only need one state update. rAF bounds that naturally; setTimeout covers
 * rAF-less runtimes; a synchronous passthrough keeps non-DOM hosts (tests,
 * headless) deterministic. Returning undefined means the run already happened.
 */
const schedulePublishFlush: (run: () => void) => CancelScheduled | undefined =
	typeof requestAnimationFrame === "function"
		? (run) => {
				const id = requestAnimationFrame(run);
				return () => cancelAnimationFrame(id);
			}
		: typeof setTimeout === "function"
			? (run) => {
					const id = setTimeout(run, LAYOUT_TRANSLATE_PUBLISH_COALESCE_MS);
					return () => clearTimeout(id);
				}
			: (run) => {
					run();
					return undefined;
				};

/**
 * Streaming batches settle continuously (bounded concurrency); each one used to
 * replace the whole items state and re-render every mounted page. Coalesce
 * publishes into one state update per window. Trailing edge only: the final
 * job result supersedes, so `cancel()` drops what is still queued.
 */
export function createTranslatePublishCoalescer(
	flush: (items: LayoutTranslateItem[]) => void,
): { push: (items: LayoutTranslateItem[]) => void; cancel: () => void } {
	let pending: LayoutTranslateItem[] | null = null;
	let cancelScheduled: CancelScheduled | undefined;
	let closed = false;
	return {
		push(items) {
			if (closed) return;
			pending = items;
			if (cancelScheduled) return;
			cancelScheduled =
				schedulePublishFlush(() => {
					cancelScheduled = undefined;
					const next = pending;
					pending = null;
					if (next) flush(next);
				}) ?? undefined;
		},
		cancel() {
			closed = true;
			cancelScheduled?.();
			cancelScheduled = undefined;
			pending = null;
		},
	};
}

/** Reconcile a streamed shared-job snapshot into the viewer's job state. */
export function buildSharedSnapshotJobState(
	prev: LayoutTranslateJobState,
	job: JobSnapshot,
	snapshot: TranslationSnapshot,
	prepared: readonly LayoutTranslateItem[],
	mode: "document" | number,
	runScopeIds: readonly string[],
): LayoutTranslateJobState {
	const byId = new Map(prepared.map((item) => [item.id, item]));
	const items = snapshot.items.map((item) => {
		const cached = byId.get(item.id);
		return cached?.source === item.source
			? { ...cached, ...item, reflow: item.reflow ?? cached.reflow }
			: item;
	});
	const projected =
		mode === "document"
			? items
			: items.filter((item) => item.pageIndex === mode);
	const pending = hasPendingLayoutTranslateItems(projected);
	const active = job.state === "queued" || job.state === "running";
	const visibleItems =
		mode === "document"
			? projected
			: mergeTranslatePageItems(prev.items, mode, projected);
	const retranslating = active && Boolean(snapshot.retranslating);
	const wasRetranslating = Boolean(
		prev.retranslating || snapshot.retranslating,
	);
	return {
		...prev,
		status:
			job.state === "cancelled"
				? wasRetranslating
					? pending
						? "partial"
						: "done"
					: "cancelled"
				: active && (mode === "document" || pending)
					? "running"
					: pending
						? "partial"
						: "done",
		scope: mode === "document" ? "document" : "page",
		reflowPageOnly: mode !== "document",
		items:
			job.state === "cancelled" && !wasRetranslating
				? resetRunningTranslateItems(visibleItems)
				: visibleItems,
		cacheKey: snapshot.cacheKey,
		fromCache: snapshot.fromCache ?? false,
		runScope: runScopeIds.length > 0 ? "pending" : "all",
		runScopeIds,
		partialCompletionFailed: !active && pending,
		retranslating,
		retranslateProgress: retranslating
			? (snapshot.retranslateProgress ?? null)
			: null,
		retranslatePages: retranslating
			? (snapshot.retranslatePages ?? null)
			: null,
		layoutWarnings: snapshot.layoutWarnings ?? prev.layoutWarnings,
		layoutPageCount:
			snapshot.layoutPageCount === undefined
				? prev.layoutPageCount
				: snapshot.layoutPageCount,
	};
}

/** Reconcile a snapshot-less job status tick into the viewer's job state. */
export function buildCompactMetadataJobState(
	prev: LayoutTranslateJobState,
	job: JobSnapshot,
	mode: "document" | number,
	meta?: TranslationWireMeta,
): LayoutTranslateJobState {
	const active = job.state === "queued" || job.state === "running";
	const keepRetained = Boolean(prev.retranslating || meta?.retranslating);
	const retranslating = active && keepRetained;
	const pending = hasPendingLayoutTranslateItems(prev.items);
	return {
		...prev,
		scope: mode === "document" ? "document" : "page",
		reflowPageOnly: mode !== "document",
		status:
			job.state === "cancelled"
				? keepRetained
					? pending
						? "partial"
						: "done"
					: "cancelled"
				: job.state === "failed" || job.state === "skipped"
					? keepRetained
						? pending
							? "partial"
							: "done"
						: "partial"
					: job.state === "succeeded"
						? "done"
						: "running",
		retranslating,
		retranslateProgress: retranslating
			? (meta?.retranslateProgress ?? prev.retranslateProgress ?? null)
			: null,
		retranslatePages: retranslating
			? (meta?.retranslatePages ?? prev.retranslatePages ?? null)
			: null,
	};
}

/** Build the adopted job state for a paired comparison pane. */
export function buildAdoptedComparisonJob(
	sourceJob: LayoutTranslateJobState,
): LayoutTranslateJobState {
	const items =
		sourceJob.status === "running"
			? resetRunningTranslateItems(sourceJob.items)
			: sourceJob.items;
	return layoutTranslateJobPatch({
		...sourceJob,
		items,
		status: hasPendingLayoutTranslateItems(items) ? "partial" : "done",
		fromCache: true,
	});
}

/** Build the retry seed items and running job state for a local document retry. */
export function buildRetrySeedAndJob(
	job: LayoutTranslateJobState,
	mode: "pending" | "all",
	cacheKey: LayoutTranslateCacheKey,
	scopeIds: readonly string[],
): { seed: LayoutTranslateItem[]; running: LayoutTranslateJobState } {
	const seed = job.items.map(
		(item): LayoutTranslateItem =>
			mode === "pending" && item.translated?.trim()
				? item
				: {
						...item,
						status: mode === "all" ? "pending" : "running",
						error: undefined,
					},
	);
	const running: LayoutTranslateJobState = {
		...job,
		status: "running",
		items: seed,
		cacheKey,
		scope: mode === "pending" ? "document" : job.scope,
		runScope: mode,
		reflowPageOnly: false,
		runScopeIds: scopeIds,
		partialCompletionFailed: false,
	};
	return { seed, running };
}

/**
 * Cache-first hydration fast-path for `startSharedDocumentTranslate`:
 * reads the translation and layout sidecars, prepares reflow IR, and returns
 * the painted job when cached blocks can be shown without queueing a Host job.
 */
export async function tryHydrateCachedDocumentTranslation(options: {
	vaultPath: string | null | undefined;
	docId: string;
	paperAbsPath: string | null | undefined;
	paperRelPath: string | null | undefined;
	layoutRawRegions: PdfLayoutRegion[] | null;
	cacheKey: LayoutTranslateCacheKey;
	currentJob: LayoutTranslateJobState;
	completePending: boolean;
	signal: AbortSignal;
	prepareReflow: (
		items: LayoutTranslateItem[],
		signal?: AbortSignal,
		rawRegions?: PdfLayoutRegion[],
	) => Promise<LayoutTranslateItem[]>;
}): Promise<
	| {
			hit: true;
			painted: LayoutTranslateJobState;
			pendingRequired: number;
			staleProvider: boolean;
	  }
	| { hit: false }
> {
	const {
		docId,
		paperAbsPath,
		paperRelPath,
		layoutRawRegions,
		cacheKey,
		currentJob,
		completePending,
		signal,
		prepareReflow,
	} = options;
	const sidecar = await readLayoutTranslateSidecar(paperAbsPath, cacheKey, {
		matchLanguageOnly: true,
	});
	if (signal.aborted || !sidecar?.items.length) return { hit: false };
	const sidecarKey = sidecar.source
		? layoutTranslateSidecarCacheKey(sidecar)
		: cacheKey;
	const sameProvider = sameLayoutTranslateCacheKey(sidecarKey, cacheKey);
	const layout = paperAbsPath ? await readLayoutSidecar(paperAbsPath) : null;
	if (
		signal.aborted ||
		!layout ||
		!layoutSidecarBlocksAnalysis(false, layout)
	) {
		return { hit: false };
	}
	let raw = layoutRawRegions;
	if (!raw?.length && !layoutSidecarNeedsTextLayer(layout)) {
		raw = layout.regions;
		setLayoutDocumentResult(
			buildLayoutDocumentResult(docId, mergeCaptionsIntoHosts(raw), raw),
		);
	}
	if (signal.aborted || !raw?.length) return { hit: false };
	const prepared = await prepareReflow(
		toLayoutTranslateItems(listTranslatableLayoutRegions(raw)),
		signal,
		raw,
	);
	if (signal.aborted) return { hit: false };
	// A page run can be in memory before its sidecar flush. A
	// gesture must count those blocks as done; restore keeps
	// the sidecar-only hydrate.
	const memoryItems =
		completePending &&
		sameProvider &&
		sameLayoutTranslateCacheIdentity(currentJob.cacheKey, cacheKey)
			? currentJob.items
			: [];
	const hydration = hydrateLayoutTranslateItems(
		reuseCompletedTranslateItems(prepared, memoryItems),
		sidecar,
		{ requireReflowSentencePairs: true },
	);
	// Cached blocks paint immediately, but a live job still has to be
	// followed: stopping here would leave the pane on the sidecar while
	// the real job runs.
	if (
		!hydration.fromCache ||
		(await hasLiveLayoutTranslateJob(options.vaultPath, paperRelPath)) ||
		signal.aborted
	) {
		return { hit: false };
	}
	const painted = layoutTranslateJobPatch({
		status: hydration.pendingRequired > 0 ? "partial" : "done",
		scope: "document",
		reflowPageOnly: false,
		items: hydration.items,
		cacheKey: sameProvider ? cacheKey : sidecarKey,
		fromCache: true,
		runScope: "all",
		runScopeIds: [],
		layoutWarnings: layout.source.completeness?.warnings ?? [],
		layoutPageCount: layout.source.completeness?.pageCount ?? null,
	});
	return {
		hit: true,
		painted,
		pendingRequired: hydration.pendingRequired,
		staleProvider: !sameProvider,
	};
}

export type DerivedLayoutTranslateMetrics = {
	layoutTranslateRunning: boolean;
	layoutTranslatePendingRequired: number;
	layoutTranslatePageStateByPage: ReadonlyMap<number, LayoutTranslatePageState>;
	rawTranslateProgress: number | null;
	layoutTranslatePreparing: boolean;
	layoutTranslatePageCounts: { done: number; total: number } | null;
	layoutTranslateWaiting: boolean;
	layoutTranslateActive: boolean;
	layoutTranslateLabelKey:
		| "pdf.layoutTranslate.waiting"
		| "pdf.layoutTranslate.start"
		| "pdf.layoutTranslate.queued"
		| "pdf.layoutTranslate.stop"
		| "pdf.layoutTranslate.show"
		| "pdf.layoutTranslate.hide";
	layoutTranslateFailureDetail: string | null;
	layoutTranslatePartialVisible: boolean;
	partialPageRange: { start: number; end: number } | null;
	layoutWarningPages: string;
	layoutWarningPageCount: number;
	translatedPageCount: number;
	layoutTranslateTranslatedCount: number;
};

/** Pure derivation of toolbar/progress/partial-dialog view metrics. */
export function deriveLayoutTranslateMetrics(input: {
	job: LayoutTranslateJobState;
	reflowItems: readonly LayoutTranslateItem[];
	hiddenPageIndexes: ReadonlySet<number>;
	deferPdf: boolean;
	reflowReady: boolean;
	reflowFinalFailed: boolean;
	reflowPages: { done: number; total: number } | null;
	sourcePreparing: boolean;
	cacheOnly: boolean;
	layoutTranslateQueued: boolean;
	layoutTranslateFailure: string | null;
}): DerivedLayoutTranslateMetrics {
	const {
		job,
		reflowItems,
		hiddenPageIndexes,
		deferPdf,
		reflowReady,
		reflowFinalFailed,
		reflowPages,
		sourcePreparing,
		cacheOnly,
		layoutTranslateQueued,
		layoutTranslateFailure,
	} = input;

	const layoutTranslateRunning = job.status === "running";
	const retranslating = layoutTranslateRunning && Boolean(job.retranslating);
	const layoutTranslatePendingRequired = countPendingLayoutTranslateItems(
		job.items,
	);
	const textProgress = retranslating
		? null
		: layoutTranslatePageProgress(
				job.items,
				job.runScope === "all" || job.runScopeIds.length === 0
					? null
					: job.runScopeIds,
			);
	const hasTranslatedText = job.items.some(
		(item) => item.status === "done" && Boolean(item.translated?.trim()),
	);
	const reflowPossible = job.items.some((item) => Boolean(item.reflow));
	const previewPending =
		!retranslating &&
		!deferPdf &&
		reflowPossible &&
		hasTranslatedText &&
		!reflowReady &&
		(layoutTranslateRunning ||
			job.status === "done" ||
			job.status === "partial");
	const finalReflowFailed =
		!layoutTranslateRunning && previewPending && reflowFinalFailed;
	const pagesAwaitingPreview = layoutTranslatePagesAwaitingPreview(
		reflowItems,
		previewPending && !finalReflowFailed,
	);
	const layoutTranslatePageStateByPage = layoutTranslatePageStates(
		reflowItems,
		hiddenPageIndexes,
		pagesAwaitingPreview,
	);
	const rawTranslateProgress =
		job.status === "cancelled"
			? null
			: retranslating
				? (job.retranslateProgress ?? null)
				: layoutTranslateDisplayRatio(
						layoutTranslateRunning && sourcePreparing ? null : textProgress,
						(layoutTranslateRunning || previewPending) && !finalReflowFailed,
						reflowPages,
						cacheOnly,
					);
	const layoutTranslatePreparing =
		previewPending && !layoutTranslateRunning && !finalReflowFailed;
	const layoutTranslatePageCounts = retranslating
		? (job.retranslatePages ?? null)
		: layoutTranslatePreparing
			? reflowPages
			: textProgress
				? { done: textProgress.pagesDone, total: textProgress.pagesTotal }
				: null;
	const layoutTranslateWaiting = job.status === "waitingLayout";
	const layoutTranslateActive =
		layoutTranslateRunning ||
		job.items.some(
			(item) => item.translated && !hiddenPageIndexes.has(item.pageIndex),
		);
	const layoutTranslateLabelKey = layoutTranslateWaiting
		? "pdf.layoutTranslate.waiting"
		: job.scope === "page"
			? "pdf.layoutTranslate.start"
			: layoutTranslateQueued
				? "pdf.layoutTranslate.queued"
				: layoutTranslateRunning
					? "pdf.layoutTranslate.stop"
					: hiddenPageIndexes.size > 0
						? "pdf.layoutTranslate.show"
						: job.scope === "document" && layoutTranslateActive
							? "pdf.layoutTranslate.hide"
							: "pdf.layoutTranslate.start";

	let layoutTranslateFailureDetail: string | null = null;
	if (layoutTranslateFailure) {
		if (layoutTranslatePendingRequired <= 0) {
			layoutTranslateFailureDetail = layoutTranslateFailure;
		} else {
			const echoed = i18n.t("app:tasks.layoutTranslatePartial", {
				translated: Math.max(
					0,
					job.items.length - layoutTranslatePendingRequired,
				),
				total: job.items.length,
				pending: layoutTranslatePendingRequired,
			});
			layoutTranslateFailureDetail =
				layoutTranslateFailure === echoed ? null : layoutTranslateFailure;
		}
	}

	const layoutTranslatePartialVisible =
		job.scope === "document" &&
		(layoutTranslatePendingRequired > 0 ||
			job.layoutWarnings.length > 0 ||
			Boolean(layoutTranslateFailureDetail)) &&
		!layoutTranslateRunning &&
		!layoutTranslateWaiting;

	const partialPageRange = layoutTranslatePendingPageRange(job.items);
	const warningPages = [
		...new Set(job.layoutWarnings.flatMap((warning) => warning.pages)),
	];
	const layoutWarningPages = formatLayoutPageRanges(warningPages);
	const layoutWarningPageCount = warningPages.length;
	const translatedPageCount = new Set(
		job.items
			.filter((item) => item.translated?.trim())
			.map((item) => item.pageIndex),
	).size;
	const layoutTranslateTranslatedCount = Math.max(
		0,
		job.items.length - layoutTranslatePendingRequired,
	);

	return {
		layoutTranslateRunning,
		layoutTranslatePendingRequired,
		layoutTranslatePageStateByPage,
		rawTranslateProgress,
		layoutTranslatePreparing,
		layoutTranslatePageCounts,
		layoutTranslateWaiting,
		layoutTranslateActive,
		layoutTranslateLabelKey,
		layoutTranslateFailureDetail,
		layoutTranslatePartialVisible,
		partialPageRange,
		layoutWarningPages,
		layoutWarningPageCount,
		translatedPageCount,
		layoutTranslateTranslatedCount,
	};
}
