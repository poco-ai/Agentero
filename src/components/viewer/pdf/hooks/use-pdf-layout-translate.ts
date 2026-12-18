import { type ReflowContext, usePdfReflow } from "./use-pdf-reflow";
/**
 * Translation view state for the PDF toolbar and page tags. Paper-wide work is
 * owned by JobCenter; viewers subscribe without owning its lifetime. Loose PDF
 * and standalone page runs use a local abort controller.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { JobSnapshot } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { sameRelPaperPath } from "@/lib/core/path";
import { backgroundTasksStore } from "@/lib/jobs/background-tasks";
import { cancelTask } from "@/lib/jobs/tasks";
import { stripEmbedPdfRevision } from "@/lib/pdf/document-id";
import {
	applyLayoutTranslateSidecar,
	buildLayoutDocumentResult,
	countPendingLayoutTranslateItems,
	currentLayoutTranslateCacheKey,
	enqueuePaperLayoutAnalysis,
	flushLayoutTranslateSidecar,
	formatLayoutPageRanges,
	groupLayoutTranslateItemsByPage,
	hasPendingLayoutTranslateItems,
	hydrateLayoutTranslateItems,
	type LayoutCompletenessWarning,
	type LayoutTranslateCacheKey,
	type LayoutTranslateItem,
	type LayoutTranslateJobStatus,
	type LayoutTranslateRunScope,
	layoutAnalysisStore,
	layoutSentenceScope,
	layoutSidecarBlocksAnalysis,
	layoutTranslatePendingPageRange,
	listTranslatableLayoutRegions,
	mergeCaptionsIntoHosts,
	normalizeLayoutPaperKey,
	type PdfLayoutRegion,
	persistLayoutTranslateSidecarBestEffort,
	readLayoutSidecar,
	readLayoutTranslateSidecar,
	runLayoutRegionTranslate,
	setLayoutDocumentResult,
	toLayoutTranslateItems,
} from "@/lib/pdf/layout";
import {
	layoutSidecarNeedsTextLayer,
	subscribeLayoutSidecarWrite,
} from "@/lib/pdf/layout/io";
import type { LayoutTranslateWriteOptions } from "@/lib/pdf/layout/layout-translate";
import {
	type LayoutTranslatePageState,
	layoutTranslateDisplayRatio,
	layoutTranslatePageProgress,
	layoutTranslatePageStates,
	layoutTranslatePagesAwaitingPreview,
} from "@/lib/pdf/layout/layout-translate-progress";
import {
	isInsidePreservedRegion,
	preservedLayoutRegions,
} from "@/lib/pdf/layout/translation-exclusions";
import {
	observePaperTranslation,
	type TranslationSnapshot,
	type TranslationWireMeta,
} from "@/lib/pdf/layout/translation-job";
import { captureLayoutTarget } from "@/lib/pdf/layout/write-target";
import { notifyError, notifyWarning } from "@/lib/shell/notify";
import { displayTranslateError } from "@/lib/translate";

export type UsePdfLayoutTranslateOptions = {
	reflowContext?: ReflowContext;
	deferPdf?: boolean;
	docId: string;
	/** Translation-only panes hydrate completed overlays from the shared cache. */
	translationPane?: boolean;
	translationSourceId?: string | null;
	/** Pre-merge regions from {@link usePdfLayoutRegions}; the translate source. */
	layoutRawRegions: PdfLayoutRegion[] | null;
	/** Paper folder path; when present, full-document translations cache under source/. */
	paperAbsPath?: string | null;
	/** Vault-relative paper path; matches background-task rows to this paper. */
	paperRelPath?: string | null;
	/** Stable paper identifier for per-document Agent session reuse. */
	paperKey?: string | null;
	/** Vault root passed to the Agent as its cwd. */
	vaultPath?: string | null;
	/** Viewer PDF bytes; hashed into the reflow IR cache key. */
	pdfBytes?: ArrayBuffer | null;
};

/** View model for the partial-translation button and its anchored dialog. */
export type PdfLayoutTranslatePartial = {
	pendingRequired: number;
	translatedCount: number;
	totalCount: number;
	/** 1-based inclusive page span of the untranslated blocks. */
	pageRange: { start: number; end: number } | null;
	/** The trigger is rendered only while true (no translation run in flight). */
	visible: boolean;
	open: boolean;
	/** A completion / retranslate attempt already ran and gaps remain. */
	completionFailed: boolean;
	/**
	 * Host failure that the partial summary does not already say, such as a
	 * stalled formula call. Null when there is nothing extra to show.
	 */
	failureMessage: string | null;
	/** Localized, 1-based page ranges with no layout text result. */
	layoutWarningPages: string | null;
	layoutWarningCount: number;
	layoutPageCount: number | null;
	translatedPageCount: number;
	onOpenChange: (open: boolean) => void;
	onCompleteMissing: () => void;
	onRetranslateAll: () => void;
	onReparseAndTranslate: () => void;
};

export type PdfLayoutTranslate = {
	reflowBusy: boolean;
	reflowReady: boolean;
	/** Finished translated PDF bytes for the in-app display renderer. */
	reflowOutput: Uint8Array | null;
	exportTranslatedPdf: (dual?: boolean) => Promise<void>;
	/** Progressive bulk-translate overlays (body text / abstract / header), bucketed by page. */
	layoutTranslateItemsByPage: ReadonlyMap<
		number,
		readonly LayoutTranslateItem[]
	>;
	/** One-page tag state, keyed by 0-based page index. */
	layoutTranslatePageStateByPage: ReadonlyMap<number, LayoutTranslatePageState>;
	layoutTranslateRunning: boolean;
	/** Final corrected preview/export output is still building after items settled. */
	layoutTranslatePreparing: boolean;
	/** Queued behind layout analysis; toolbar shows the waiting state. */
	layoutTranslateWaiting: boolean;
	layoutTranslateQueued: boolean;
	/** Running, or finished with overlays still painted. */
	layoutTranslateActive: boolean;
	/** Toolbar button label for the current job phase. */
	layoutTranslateLabel: string;
	/** Blocks with no translated text; drives the partial-translation entry. */
	layoutTranslatePendingRequired: number;
	/** At least one job block already had a translation when the job started. */
	layoutTranslateFromCache: boolean;
	/** Job phase, including `partial` after a cache hydrate or interrupted run. */
	layoutTranslateStatus: LayoutTranslateJobStatus;
	/** Partial-translation entry; render the button only when `visible`. */
	layoutTranslatePartial: PdfLayoutTranslatePartial;
	retryReflow?: () => void;
	/**
	 * Staged progress 0–1: translating owns 0–0.7 (page-normalized), typesetting
	 * 0.7–1 (generated pages). Null before the job has any blocks.
	 */
	layoutTranslateProgress: number | null;
	/** Pages done ÷ pages in the current stage, fixed when that stage starts. */
	layoutTranslatePageCounts: { done: number; total: number } | null;
	/** Toolbar button: start → stop → retry incomplete / hide or show retained translations. */
	toggleLayoutTranslate: () => void;
	/**
	 * Cache-first document translation start used by the reading-view switch.
	 * Never stops a running job and never hides painted pages.
	 * `completePending` fills sidecar gaps after cached pages paint. Only a
	 * user gesture into 译文 sets it; restore and the dual pane omit it.
	 */
	ensureLayoutTranslate: (options?: { completePending?: boolean }) => void;
	/**
	 * Reveal retained translations (clear per-page hides) without starting or
	 * stopping the job. The reading-view switch calls it when entering 译文.
	 */
	showLayoutTranslate: () => void;
	/**
	 * Cancel this paper's running/queued full-document translation. Used when
	 * the reading view returns to 原文 (including a manual translation-tab close),
	 * so the visible mode and the task state stay in sync. `stopTypeset` also
	 * ends local page generation, which is what the meter's stop square needs
	 * once the Host job has already settled.
	 */
	cancelLayoutTranslate: (options?: { stopTypeset?: boolean }) => void;
	/** Per-page tag: retry incomplete blocks, translate this page, or hide a complete page. */
	togglePageLayoutTranslate: (pageIndex: number) => void;
	/** Paragraph warning: retry a failed page's blocks without hiding it. */
	retryPageLayoutTranslate: (pageIndex: number) => void;
};

/** What a queued job should start once layout regions land. */
type LayoutTranslateWaitTarget =
	| { mode: "document" }
	| { mode: "page"; pageIndex: number };

/**
 * One bulk-translate job. `runScopeIds` is the block set the meter measures:
 * a pending-completion run must not start from the whole-document ratio.
 */
type LayoutTranslateJobState = {
	status: LayoutTranslateJobStatus;
	items: LayoutTranslateItem[];
	/**
	 * What `items` represents. The toolbar button only switches the whole
	 * document: a page-only run must not turn it into a page show/hide toggle,
	 * and clicking it starts a document run (cache-first) instead.
	 */
	scope: "none" | "document" | "page";
	reflowPageOnly?: boolean;
	/** True when the job started from (or reused) already translated blocks. */
	fromCache: boolean;
	runScope: LayoutTranslateRunScope;
	runScopeIds: readonly string[];
	/** Cache identity backing `items`; completed blocks reuse it on retries. */
	cacheKey: LayoutTranslateCacheKey | null;
	/** A completion / retranslate ran and some blocks still have no translation. */
	partialCompletionFailed: boolean;
	layoutWarnings: LayoutCompletenessWarning[];
	layoutPageCount: number | null;
};

const EMPTY_LAYOUT_TRANSLATE_JOB: LayoutTranslateJobState = {
	status: "idle",
	items: [],
	scope: "none",
	fromCache: false,
	runScope: "initial",
	runScopeIds: [],
	cacheKey: null,
	partialCompletionFailed: false,
	layoutWarnings: [],
	layoutPageCount: null,
};

type ComparisonTranslation = {
	job: LayoutTranslateJobState;
	output: Uint8Array | null;
};

const comparisonTranslations = createStore<
	Record<string, ComparisonTranslation>
>(() => ({}));

function layoutTranslateJobPatch(
	patch: Partial<LayoutTranslateJobState>,
): LayoutTranslateJobState {
	return { ...EMPTY_LAYOUT_TRANSLATE_JOB, ...patch };
}

/** Same provider / languages / service config: in-memory blocks are reusable. */
function sameLayoutTranslateCacheIdentity(
	a: LayoutTranslateCacheKey | null,
	b: LayoutTranslateCacheKey,
): boolean {
	return (
		a !== null &&
		a.providerId === b.providerId &&
		a.sourceLang === b.sourceLang &&
		a.targetLang === b.targetLang &&
		a.serviceKey === b.serviceKey
	);
}

function layoutTranslateScopeIds(
	items: readonly LayoutTranslateItem[],
	onlyPending: boolean,
): string[] {
	return items
		.filter((item) => !onlyPending || !item.translated?.trim())
		.map((item) => item.id);
}

function mergeTranslatePageItems(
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
function reuseCompletedTranslateItems(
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
function resetRunningTranslateItems(
	items: readonly LayoutTranslateItem[],
): LayoutTranslateItem[] {
	return items.map((item) =>
		item.status === "running" ? { ...item, status: "pending" } : item,
	);
}

type InitialRun = {
	previous: LayoutTranslateItem[];
} & (
	| { mode: "document"; completePending: boolean }
	| { mode: "page"; pageIndex: number }
);

type RetryRun = {
	mode: "retry";
	snapshot: ReadonlyMap<string, TranslatedSnapshot>;
};

type TranslatedSnapshot = {
	translated: string;
	sentences?: LayoutTranslateItem["sentences"];
	terminologyRevision?: string;
};

/** Remember successful translations before a run that may clear them. */
function snapshotTranslatedItems(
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
function restoreTranslatedItems(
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
function withPageItems(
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

function settleRetry(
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
function hasLiveLayoutTranslateJob(
	paperRelPath: string | null | undefined,
): boolean {
	if (!paperRelPath) return false;
	return backgroundTasksStore
		.getState()
		.tasks.some(
			(task) =>
				task.kind === "layoutTranslate" &&
				(task.status === "running" || task.status === "queued") &&
				sameRelPaperPath(task.paperPath ?? null, paperRelPath),
		);
}

function readCompactTranslationWireMeta(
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
function createTranslatePublishCoalescer(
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

export function usePdfLayoutTranslate({
	reflowContext,
	deferPdf = false,
	docId,
	layoutRawRegions,
	translationPane = false,
	translationSourceId,
	paperAbsPath,
	paperRelPath,
	paperKey,
	vaultPath,
	pdfBytes,
}: UsePdfLayoutTranslateOptions): PdfLayoutTranslate {
	const { t } = useTranslation("viewer");
	/** Progressive layout bulk-translate overlays (body text / abstract / header). */
	const [sourcePreparing, setSourcePreparing] = useState(false);
	const [cacheOnly, setCacheOnly] = useState(false);
	const [layoutTranslateQueued, setLayoutTranslateQueued] = useState(false);
	const sharedTranslateRef = useRef<{
		jobId: string | null;
		cancelRequested: boolean;
	} | null>(null);
	const [layoutTranslateJob, setLayoutTranslateJob] =
		useState<LayoutTranslateJobState>(EMPTY_LAYOUT_TRANSLATE_JOB);
	const comparisonSource = useStore(comparisonTranslations, (sources) =>
		translationSourceId ? sources[translationSourceId] : undefined,
	);
	const adoptedTranslation = useRef<ComparisonTranslation | null>(null);
	const layoutTranslateJobRef = useRef(layoutTranslateJob);
	layoutTranslateJobRef.current = layoutTranslateJob;
	const layoutTranslateQueuedRef = useRef(layoutTranslateQueued);
	layoutTranslateQueuedRef.current = layoutTranslateQueued;
	/**
	 * A gesture into 译文 that landed before layout regions existed. The
	 * auto-start effect consumes it once; restore and page tags never set it.
	 */
	const completePendingAfterLayoutRef = useRef(false);
	const beginPendingCompletionRef = useRef<
		(job: LayoutTranslateJobState) => void
	>(() => {});
	const [partialDialogOpen, setPartialDialogOpen] = useState(false);
	const [layoutTranslateFailure, setLayoutTranslateFailure] = useState<
		string | null
	>(null);
	// Visibility must not discard the translation or invalidate its reflow preview.
	const [hiddenPageIndexes, setHiddenPageIndexes] = useState<
		ReadonlySet<number>
	>(new Set());
	const {
		prepare: prepareReflow,
		reflowItems,
		reflowBusy,
		reflowReady,
		reflowFinalFailed,
		retryReflow,
		reflowOutput,
		reflowPages,
		cancelReflowBuild,
		exportTranslatedPdf,
	} = usePdfReflow(
		reflowContext,
		layoutRawRegions,
		layoutTranslateJob.items,
		layoutTranslateJob.status === "running",
		docId,
		paperAbsPath,
		paperKey,
		pdfBytes,
		layoutTranslateJob.reflowPageOnly ?? layoutTranslateJob.scope === "page",
		deferPdf,
	);
	const adoptedOutput =
		adoptedTranslation.current?.job === layoutTranslateJob
			? adoptedTranslation.current.output
			: null;
	const comparisonViewId = stripEmbedPdfRevision(docId);
	const layoutTranslateAbortRef = useRef<AbortController | null>(null);
	/** Aborts the local page-generation build owned by `usePdfReflow`. */
	const cancelReflowBuildRef = useRef(cancelReflowBuild);
	cancelReflowBuildRef.current = cancelReflowBuild;
	/** Incremented whenever a translation owner changes; stale cache hydrates cannot commit. */
	const layoutTranslateRunEpochRef = useRef(0);
	/**
	 * High-water mark of the meter for the current run. Upstream sources can
	 * step back (a reflow rebuild restarts its own ratio; a partial run ends on
	 * the settled share after a weighted preview peak), and a bar that moves
	 * backwards reads as a failure. Reset by every run entry point.
	 */
	const progressFloorRef = useRef(0);
	/** Queued target to auto-start once layout regions land. */
	const layoutTranslateWaitTargetRef = useRef<LayoutTranslateWaitTarget | null>(
		null,
	);
	const waitingAutoStartedRef = useRef(false);
	const layoutTranslateWaitToastIdRef = useRef(
		`layout-translate-wait:${docId}`,
	);
	layoutTranslateWaitToastIdRef.current = `layout-translate-wait:${docId}`;

	// Is a layout analysis queued/running for this paper? Task rows are the only
	// signal covering host-job queueing and headless runs (synthetic docIds);
	// the store UI covers row-less in-viewer runs via the real documentId.
	const layoutJobPending = useStore(backgroundTasksStore, (s) =>
		s.tasks.some(
			(task) =>
				(task.kind === "layoutAnalyze" || task.kind === "layoutRun") &&
				(task.status === "queued" || task.status === "running") &&
				sameRelPaperPath(task.paperPath, paperRelPath),
		),
	);
	const layoutUiRunning = useStore(layoutAnalysisStore, (s) => {
		if (s.ui.stage !== "running") return false;
		if (s.activeDocumentId === docId) return true;
		const activePaper = s.activePaperAbsPath;
		return (
			activePaper != null &&
			paperAbsPath != null &&
			normalizeLayoutPaperKey(activePaper) ===
				normalizeLayoutPaperKey(paperAbsPath)
		);
	});
	const parsePendingForPaper = layoutJobPending || layoutUiRunning;

	const stopLayoutTranslate = useCallback((stopTypeset = false) => {
		layoutTranslateRunEpochRef.current += 1;
		completePendingAfterLayoutRef.current = false;
		const shared = sharedTranslateRef.current;
		if (shared) shared.cancelRequested = true;
		if (shared?.jobId) cancelTask(shared.jobId);
		sharedTranslateRef.current = null;
		setLayoutTranslateQueued(false);
		layoutTranslateQueuedRef.current = false;
		layoutTranslateAbortRef.current?.abort();
		layoutTranslateAbortRef.current = null;
		setSourcePreparing(false);
		setPartialDialogOpen(false);
		setLayoutTranslateJob((prev) => {
			if (prev.status !== "running") return prev;
			const next = {
				...prev,
				status: "cancelled" as const,
				items: resetRunningTranslateItems(prev.items),
				partialCompletionFailed: false,
			};
			layoutTranslateJobRef.current = next;
			return next;
		});
		if (!stopTypeset) return;
		// The Host job may already be done while the corrected pages are still
		// generated here; the stop square has to end that local build and close
		// the meter instead of staying a dead button.
		cancelReflowBuildRef.current();
		setLayoutTranslateJob((prev) =>
			prev.status === "done" || prev.status === "partial"
				? { ...prev, status: "cancelled" }
				: prev,
		);
	}, []);

	// Translation job and block failures never raise a toast: a document run
	// reports through the partial-translation popover, and a page run marks the
	// failed paragraph's tail so the reader can retry in place. Only failures
	// outside the translation itself (layout queueing, typesetting) still notify.

	const cancelWaitingLayout = useCallback(() => {
		layoutTranslateWaitTargetRef.current = null;
		completePendingAfterLayoutRef.current = false;
		waitingAutoStartedRef.current = false;
		toast.dismiss(layoutTranslateWaitToastIdRef.current);
		setLayoutTranslateJob((prev) => {
			if (prev.status !== "waitingLayout") return prev;
			const next = { ...prev, status: "idle" as const };
			layoutTranslateJobRef.current = next;
			return next;
		});
	}, []);

	/**
	 * Stop the paper's full-document translation: cancel a layout wait, abort
	 * local work, and cancel a Host job owned by the dual-pane viewer too. Used
	 * by 原文 and by the toolbar meter's only stop surface.
	 */
	const cancelLayoutTranslate = useCallback(
		(options?: { stopTypeset?: boolean }) => {
			if (layoutTranslateWaitTargetRef.current) cancelWaitingLayout();
			stopLayoutTranslate(options?.stopTypeset ?? false);
			if (!paperRelPath) return;
			for (const task of backgroundTasksStore.getState().tasks) {
				if (task.kind !== "layoutTranslate") continue;
				if (task.status !== "running" && task.status !== "queued") continue;
				if (!sameRelPaperPath(task.paperPath ?? null, paperRelPath)) continue;
				cancelTask(task.id);
			}
		},
		[cancelWaitingLayout, paperRelPath, stopLayoutTranslate],
	);

	/**
	 * Queue the job behind layout analysis: ensure a parse is pending, park the
	 * target, and let the auto-start effect fire once regions land. Items are
	 * kept so a later start reuses completed blocks.
	 */
	const enterWaitingLayout = useCallback(
		(target: LayoutTranslateWaitTarget) => {
			// A page tag must not inherit a document gesture's completion.
			if (target.mode === "page") completePendingAfterLayoutRef.current = false;
			layoutTranslateWaitTargetRef.current = target;
			if (paperAbsPath) {
				enqueuePaperLayoutAnalysis({
					paperAbsPath,
					focus: true,
					onError: (error) => {
						if (layoutTranslateWaitTargetRef.current !== target) return;
						cancelWaitingLayout();
						// Queueing the layout analysis failed before translation
						// could start; this is not a translation result, so the
						// precondition error still surfaces.
						notifyError(displayTranslateError(errorText(error)));
					},
				});
			} else if (!parsePendingForPaper) {
				// Loose PDF with nothing to enqueue and nothing running.
				notifyError(t("pdf.layoutTranslate.needLayout"));
				return;
			}
			waitingAutoStartedRef.current = false;
			setLayoutTranslateJob((prev) => {
				const next = { ...prev, status: "waitingLayout" as const };
				layoutTranslateJobRef.current = next;
				return next;
			});
		},
		[parsePendingForPaper, paperAbsPath, cancelWaitingLayout, t],
	);

	/** Attach to the queue-owned execution. Disposal never cancels the job. */
	const attachSharedTranslate = useCallback(
		async (
			mode: "document" | number,
			start: boolean,
			ac: AbortController,
			force = false,
			runScopeIds: readonly string[] = [],
			reanalyzeLayout = false,
		): Promise<boolean> => {
			if (
				!paperAbsPath ||
				!paperRelPath ||
				!vaultPath ||
				vaultPath.startsWith("remote:")
			)
				return false;
			const shared = {
				jobId: null as string | null,
				cancelRequested: false,
			};
			sharedTranslateRef.current = shared;
			let prepared: LayoutTranslateItem[] = [];
			let latest: { job: JobSnapshot; snapshot: TranslationSnapshot } | null =
				null;
			let preparing = false;
			let sidecarReloading = false;
			let lastSidecarCompleted = -1;
			let pendingSidecarReload: {
				job: JobSnapshot;
				meta: TranslationWireMeta;
			} | null = null;
			const paint = (job: JobSnapshot, snapshot: TranslationSnapshot) => {
				if (ac.signal.aborted) return;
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
				setSourcePreparing(false);
				setLayoutTranslateQueued(job.state === "queued");
				setCacheOnly(snapshot.cacheOnly ?? false);
				setLayoutTranslateJob((prev) => {
					const visibleItems =
						mode === "document"
							? projected
							: mergeTranslatePageItems(prev.items, mode, projected);
					return {
						...prev,
						status:
							job.state === "cancelled"
								? "cancelled"
								: active && (mode === "document" || pending)
									? "running"
									: pending
										? "partial"
										: "done",
						scope: mode === "document" ? "document" : "page",
						reflowPageOnly: mode !== "document",
						items:
							job.state === "cancelled"
								? resetRunningTranslateItems(visibleItems)
								: visibleItems,
						cacheKey: snapshot.cacheKey,
						fromCache: snapshot.fromCache ?? false,
						runScope: runScopeIds.length > 0 ? "pending" : "all",
						runScopeIds,
						partialCompletionFailed: !active && pending,
						layoutWarnings: snapshot.layoutWarnings ?? prev.layoutWarnings,
						layoutPageCount:
							snapshot.layoutPageCount === undefined
								? prev.layoutPageCount
								: snapshot.layoutPageCount,
					};
				});
			};
			try {
				const subscription = await observePaperTranslation({
					vaultPath,
					paperPath: paperRelPath,
					start,
					force,
					forceLayout: reanalyzeLayout,
					purpose: runScopeIds.length > 0 ? "complete" : undefined,
					signal: ac.signal,
					onJob(jobId) {
						shared.jobId = jobId;
						if (shared.cancelRequested) cancelTask(jobId);
					},
					onUpdate(job, snapshot) {
						if (ac.signal.aborted) return;
						shared.jobId = job.id;
						setLayoutTranslateQueued(job.state === "queued");
						setLayoutTranslateFailure((prev) => {
							const next =
								job.state === "failed" ? job.error?.trim() || null : null;
							return prev === next ? prev : next;
						});
						if (!snapshot) {
							const wireMeta = readCompactTranslationWireMeta(job);
							const terminal =
								job.state === "succeeded" ||
								job.state === "failed" ||
								job.state === "cancelled" ||
								job.state === "skipped";
							if (wireMeta) {
								// Cross-window viewer: executor runs in another window and
								// sends compact metadata without `items[]`. Reload the
								// persisted sidecar serialized whenever completed count
								// advances or the job settles.
								const shouldReload =
									terminal ||
									lastSidecarCompleted < 0 ||
									wireMeta.completedCount > lastSidecarCompleted;
								if (shouldReload) {
									pendingSidecarReload = { job, meta: wireMeta };
									if (!sidecarReloading) {
										sidecarReloading = true;
										void (async () => {
											try {
												while (pendingSidecarReload && !ac.signal.aborted) {
													const next = pendingSidecarReload;
													pendingSidecarReload = null;
													let seedBase = prepared;
													if (seedBase.length === 0) {
														const raw =
															layoutRawRegions ??
															(await readLayoutSidecar(paperAbsPath))
																?.regions ??
															[];
														if (ac.signal.aborted) return;
														const seed = toLayoutTranslateItems(
															listTranslatableLayoutRegions(raw),
														);
														if (seed.length > 0) {
															seedBase = await prepareReflow(
																seed,
																ac.signal,
															).catch(() => seed);
															if (ac.signal.aborted) return;
															prepared = seedBase;
														}
													}
													const sidecar = await readLayoutTranslateSidecar(
														paperAbsPath,
														next.meta.cacheKey,
													);
													if (ac.signal.aborted) return;
													const hydrated = hydrateLayoutTranslateItems(
														seedBase,
														sidecar,
														{ requireReflowSentencePairs: true },
													);
													lastSidecarCompleted = Math.max(
														lastSidecarCompleted,
														next.meta.completedCount,
													);
													paint(next.job, {
														cacheKey: next.meta.cacheKey,
														items: hydrated.items,
														revision: next.meta.revision,
														fromCache: next.meta.fromCache,
														cacheOnly: next.meta.cacheOnly,
														layoutWarnings: next.meta.layoutWarnings,
														layoutPageCount: next.meta.layoutPageCount,
													});
												}
											} finally {
												sidecarReloading = false;
											}
										})();
									}
									return;
								}
							}
							setSourcePreparing(
								job.state === "running" || job.state === "queued",
							);
							setLayoutTranslateJob((prev) => ({
								...prev,
								scope: mode === "document" ? "document" : "page",
								reflowPageOnly: mode !== "document",
								status:
									job.state === "cancelled"
										? "cancelled"
										: job.state === "failed" || job.state === "skipped"
											? "partial"
											: job.state === "succeeded"
												? "done"
												: "running",
							}));
							if (job.state === "failed" || job.state === "skipped") {
								setSourcePreparing(false);
							}
							return;
						}
						latest = { job, snapshot };
						// Local execution shares prepared IR directly. Other windows
						// prepare it once against their own PDF before rendering.
						if (snapshot.items.some((item) => item.reflow)) {
							prepared = snapshot.items;
							paint(job, snapshot);
						} else if (prepared.length > 0) {
							paint(job, snapshot);
						} else if (!preparing) {
							preparing = true;
							void prepareReflow(snapshot.items, ac.signal)
								.then((items) => {
									prepared = items;
									if (latest) paint(latest.job, latest.snapshot);
								})
								.catch((error) => {
									if (ac.signal.aborted) return;
									prepared = snapshot.items;
									if (latest) paint(latest.job, latest.snapshot);
									notifyError(t("pdf.layoutTranslate.reflowFailed"), {
										description: errorText(error),
									});
								});
						}
					},
				});
				if (!subscription) {
					if (sharedTranslateRef.current === shared)
						sharedTranslateRef.current = null;
					return false;
				}
				shared.jobId = subscription.jobId;
				return true;
			} catch (error) {
				if (sharedTranslateRef.current === shared)
					sharedTranslateRef.current = null;
				throw error;
			}
		},
		[paperAbsPath, paperRelPath, vaultPath, prepareReflow, layoutRawRegions, t],
	);

	const canShareDocument = Boolean(
		paperAbsPath &&
			paperRelPath &&
			vaultPath &&
			!vaultPath.startsWith("remote:"),
	);

	// Replacing a viewer subscription only detaches it. Explicit cancellation
	// of the shared host job remains owned by stopLayoutTranslate.
	const beginRun = useCallback(() => {
		layoutTranslateRunEpochRef.current++;
		layoutTranslateAbortRef.current?.abort();
		const ac = new AbortController();
		layoutTranslateAbortRef.current = ac;
		return ac;
	}, []);

	const startSharedDocumentTranslate = useCallback(
		(
			force = false,
			runScopeIds: readonly string[] = [],
			reanalyzeLayout = false,
			completePending = false,
		) => {
			const ac = beginRun();
			progressFloorRef.current = 0;
			setHiddenPageIndexes(new Set());
			setPartialDialogOpen(false);
			setSourcePreparing(true);
			setLayoutTranslateQueued(false);
			layoutTranslateQueuedRef.current = false;
			sharedTranslateRef.current = null;
			setLayoutTranslateJob((prev) => {
				const next = {
					...prev,
					scope: "document" as const,
					reflowPageOnly: false,
					status: "running" as const,
					...(runScopeIds.length > 0
						? {
								runScope: "pending" as const,
								runScopeIds,
								partialCompletionFailed: false,
							}
						: {}),
				};
				layoutTranslateJobRef.current = next;
				return next;
			});
			void (async () => {
				// Opening cached translations must not wait for a translation slot.
				// Explicit completion/retranslation still belongs to the shared job.
				if (!force && runScopeIds.length === 0 && !reanalyzeLayout) {
					const cacheKey = currentLayoutTranslateCacheKey();
					const sidecar = await readLayoutTranslateSidecar(
						paperAbsPath,
						cacheKey,
					);
					if (ac.signal.aborted) return;
					if (sidecar?.items.length) {
						const layout = paperAbsPath
							? await readLayoutSidecar(paperAbsPath)
							: null;
						if (ac.signal.aborted) return;
						if (layout && layoutSidecarBlocksAnalysis(false, layout)) {
							let raw = layoutRawRegions;
							if (!raw?.length && !layoutSidecarNeedsTextLayer(layout)) {
								raw = layout.regions;
								setLayoutDocumentResult(
									buildLayoutDocumentResult(
										docId,
										mergeCaptionsIntoHosts(raw),
										raw,
									),
								);
							}
							if (ac.signal.aborted) return;
							if (raw?.length) {
								const prepared = await prepareReflow(
									toLayoutTranslateItems(listTranslatableLayoutRegions(raw)),
									ac.signal,
									raw,
								);
								if (ac.signal.aborted) return;
								// A page run can be in memory before its sidecar flush. A
								// gesture must count those blocks as done; restore keeps
								// the sidecar-only hydrate.
								const memoryItems =
									completePending &&
									sameLayoutTranslateCacheIdentity(
										layoutTranslateJobRef.current.cacheKey,
										cacheKey,
									)
										? layoutTranslateJobRef.current.items
										: [];
								const hydration = hydrateLayoutTranslateItems(
									reuseCompletedTranslateItems(prepared, memoryItems),
									sidecar,
									{
										requireReflowSentencePairs: true,
									},
								);
								// Cached blocks paint immediately, but a live job still has to be
								// followed: stopping here would leave the pane on the sidecar while
								// the real job runs. Fall through to `attachSharedTranslate`.
								if (
									hydration.fromCache &&
									!hasLiveLayoutTranslateJob(paperRelPath)
								) {
									setCacheOnly(true);
									setSourcePreparing(false);
									const painted = layoutTranslateJobPatch({
										status: hydration.pendingRequired > 0 ? "partial" : "done",
										scope: "document",
										reflowPageOnly: false,
										items: hydration.items,
										cacheKey,
										fromCache: true,
										runScope: "all",
										runScopeIds: [],
										layoutWarnings: layout?.source.completeness?.warnings ?? [],
										layoutPageCount:
											layout?.source.completeness?.pageCount ?? null,
									});
									layoutTranslateJobRef.current = painted;
									setLayoutTranslateJob(painted);
									// Paint first. A gesture may then queue only the missing
									// blocks; this return still owns the no-request cache path.
									if (
										completePending &&
										hydration.pendingRequired > 0 &&
										!ac.signal.aborted
									) {
										beginPendingCompletionRef.current(painted);
									}
									if (layoutTranslateAbortRef.current === ac)
										layoutTranslateAbortRef.current = null;
									return;
								}
							}
						}
					}
				}
				if (ac.signal.aborted) return;
				setCacheOnly(false);
				setLayoutTranslateQueued(true);
				layoutTranslateQueuedRef.current = true;
				await attachSharedTranslate(
					"document",
					true,
					ac,
					force,
					runScopeIds,
					reanalyzeLayout,
				);
			})().catch((error) => {
				if (ac.signal.aborted) return;
				setSourcePreparing(false);
				setLayoutTranslateQueued(false);
				layoutTranslateQueuedRef.current = false;
				setLayoutTranslateJob((prev) => {
					const next = { ...prev, status: "partial" as const };
					layoutTranslateJobRef.current = next;
					return next;
				});
				// Queueing / cache / typesetting failures are not translation
				// results: they keep their own prompt instead of the removed
				// translation-failure toast.
				notifyError(displayTranslateError(errorText(error)));
			});
		},
		[
			attachSharedTranslate,
			beginRun,
			paperAbsPath,
			paperRelPath,
			layoutRawRegions,
			docId,
			prepareReflow,
		],
	);

	// Cache policy differs by entry: a page fills its own gaps immediately,
	// while the document paints any hit and waits for an explicit completion.
	const prepareLocalRun = useCallback(
		async (
			ac: AbortController,
			cacheKey: LayoutTranslateCacheKey,
			seed: LayoutTranslateItem[],
			run: InitialRun,
		) => {
			const sidecar = await readLayoutTranslateSidecar(paperAbsPath, cacheKey);
			if (ac.signal.aborted) return null;
			const prepared = await prepareReflow(seed, ac.signal);
			if (ac.signal.aborted) return null;
			setSourcePreparing(false);
			// Protected formula/style sources can match in-memory translations only
			// after preparation, including blocks not yet flushed to disk.
			const hydration = hydrateLayoutTranslateItems(
				reuseCompletedTranslateItems(prepared, run.previous),
				sidecar,
				{ requireReflowSentencePairs: true },
			);
			const { items, fromCache, pendingRequired } = hydration;
			if (run.mode === "page") {
				const needsRun = hasPendingLayoutTranslateItems(items);
				setCacheOnly(!needsRun);
				setLayoutTranslateJob((prev) =>
					withPageItems(prev, run.pageIndex, items, needsRun),
				);
				return needsRun ? items : null;
			}
			setCacheOnly(fromCache);
			const painted: LayoutTranslateJobState = {
				...layoutTranslateJobRef.current,
				status: !fromCache ? "running" : pendingRequired ? "partial" : "done",
				items,
				fromCache,
				runScopeIds: items.map((item) => item.id),
			};
			layoutTranslateJobRef.current = painted;
			setLayoutTranslateJob(painted);
			if (!fromCache) return items;
			if (run.completePending && pendingRequired > 0)
				beginPendingCompletionRef.current(painted);
			return null;
		},
		[paperAbsPath, prepareReflow],
	);

	/** A local run owns progress and sidecar writes until cancelled or replaced.
	 * Retries only persist after restoring old translations for failed blocks. */
	const runLocalTranslate = useCallback(
		async (
			ac: AbortController,
			cacheKey: LayoutTranslateCacheKey,
			seed: LayoutTranslateItem[],
			run: InitialRun | RetryRun,
		) => {
			const current = () =>
				!ac.signal.aborted && layoutTranslateAbortRef.current === ac;
			const page = run.mode === "page" ? run.pageIndex : null;
			const writeOptions: LayoutTranslateWriteOptions = {
				signal: ac.signal,
				preserveExisting: page !== null,
			};
			const publishes = createTranslatePublishCoalescer((next) => {
				if (!current()) return;
				if (run.mode !== "retry")
					persistLayoutTranslateSidecarBestEffort(
						paperAbsPath,
						cacheKey,
						next,
						writeOptions,
					);
				setLayoutTranslateJob((prev) => ({
					...prev,
					status: prev.status === "cancelled" ? "cancelled" : "running",
					items:
						page === null
							? next
							: mergeTranslatePageItems(prev.items, page, next),
				}));
			});
			let attached = false;
			try {
				if (page !== null) {
					attached = await attachSharedTranslate(page, false, ac);
					if (attached || !current()) return;
				}
				writeOptions.target = await captureLayoutTarget(paperAbsPath);
				if (!current()) return;
				const items =
					run.mode !== "retry"
						? await prepareLocalRun(ac, cacheKey, seed, run)
						: seed;
				if (!items || !current()) return;
				const final = await runLayoutRegionTranslate({
					items,
					signal: ac.signal,
					paperKey,
					vaultPath,
					onUpdate: (next) => {
						if (current()) publishes.push(next);
					},
				});
				if (!current()) return;
				// Don't let a queued progress frame schedule a second, older write
				// while the final sidecar is being flushed.
				publishes.cancel();
				const settled =
					run.mode === "retry"
						? restoreTranslatedItems(final, run.snapshot)
						: final;
				await flushLayoutTranslateSidecar(
					paperAbsPath,
					cacheKey,
					settled,
					writeOptions,
				);
				if (!current()) return;
				setLayoutTranslateJob((prev) => {
					if (page !== null) return withPageItems(prev, page, settled, false);
					if (run.mode === "retry") return settleRetry(prev, settled, false);
					return {
						...prev,
						status: hasPendingLayoutTranslateItems(settled)
							? "partial"
							: "done",
						items: settled,
						partialCompletionFailed: false,
					};
				});
			} catch (error) {
				if (!current()) return;
				setLayoutTranslateJob((prev) => {
					if (run.mode === "document") return { ...prev, status: "partial" };
					const items = resetRunningTranslateItems(prev.items);
					if (run.mode === "page") return { ...prev, status: "partial", items };
					return settleRetry(
						prev,
						restoreTranslatedItems(items, run.snapshot),
						true,
					);
				});
				// Individual block failures are in-band; only infrastructure errors prompt.
				notifyError(displayTranslateError(errorText(error)));
			} finally {
				publishes.cancel();
				if (!attached && layoutTranslateAbortRef.current === ac) {
					if (!ac.signal.aborted) setSourcePreparing(false);
					layoutTranslateAbortRef.current = null;
				}
			}
		},
		[attachSharedTranslate, paperAbsPath, paperKey, prepareLocalRun, vaultPath],
	);

	const revealPage = useCallback((pageIndex: number) => {
		setHiddenPageIndexes((hidden) => {
			if (!hidden.has(pageIndex)) return hidden;
			const next = new Set(hidden);
			next.delete(pageIndex);
			return next;
		});
	}, []);

	const startLayoutTranslate = useCallback(
		({
			completePending = false,
			pageIndex,
		}: {
			completePending?: boolean;
			pageIndex?: number;
		} = {}) => {
			if (pageIndex === undefined && canShareDocument) {
				startSharedDocumentTranslate(false, [], false, completePending);
				return;
			}
			const raw = layoutRawRegions;
			if (!raw?.length) {
				completePendingAfterLayoutRef.current = completePending;
				enterWaitingLayout(
					pageIndex === undefined
						? { mode: "document" }
						: { mode: "page", pageIndex },
				);
				return;
			}
			completePendingAfterLayoutRef.current = false;
			const regions = listTranslatableLayoutRegions(raw);
			const selected =
				pageIndex === undefined
					? regions
					: regions.filter((region) => region.pageIndex === pageIndex);
			if (selected.length === 0) {
				// A queued page can contain only figures or references after parsing.
				if (layoutTranslateJobRef.current.status === "waitingLayout")
					cancelWaitingLayout();
				notifyError(t("pdf.layoutTranslate.noText"));
				return;
			}
			const ac = beginRun();
			setSourcePreparing(true);
			const cacheKey = currentLayoutTranslateCacheKey();
			const current = layoutTranslateJobRef.current;
			const previous = sameLayoutTranslateCacheIdentity(
				current.cacheKey,
				cacheKey,
			)
				? pageIndex === undefined
					? current.items
					: current.items.filter((item) => item.pageIndex === pageIndex)
				: [];
			const seed = reuseCompletedTranslateItems(
				toLayoutTranslateItems(selected),
				previous,
			);
			if (pageIndex === undefined) {
				setHiddenPageIndexes(new Set());
				progressFloorRef.current = 0;
				const job = layoutTranslateJobPatch({
					status: "running",
					items: seed,
					scope: "document",
					reflowPageOnly: false,
					runScopeIds: layoutTranslateScopeIds(seed, true),
					cacheKey,
				});
				layoutTranslateJobRef.current = job;
				setLayoutTranslateJob(job);
				void runLocalTranslate(ac, cacheKey, seed, {
					mode: "document",
					previous,
					completePending,
				});
				return;
			}

			revealPage(pageIndex);
			// A subset must not turn the toolbar into a document visibility toggle.
			setLayoutTranslateJob((prev) => ({
				...prev,
				status: "running",
				scope: prev.scope === "document" ? "document" : "page",
				reflowPageOnly: true,
				cacheKey,
				runScope: "all",
				runScopeIds: [],
				items: mergeTranslatePageItems(
					resetRunningTranslateItems(prev.items),
					pageIndex,
					seed,
				),
			}));
			void runLocalTranslate(ac, cacheKey, seed, {
				mode: "page",
				pageIndex,
				previous,
			});
		},
		[
			beginRun,
			cancelWaitingLayout,
			canShareDocument,
			enterWaitingLayout,
			layoutRawRegions,
			revealPage,
			runLocalTranslate,
			startSharedDocumentTranslate,
			t,
		],
	);
	/** Cache-miss fallback from the translation pane's hydrate effect. */
	const startLayoutTranslateRef = useRef(startLayoutTranslate);
	startLayoutTranslateRef.current = startLayoutTranslate;

	const startPageLayoutTranslate = useCallback(
		(pageIndex: number) => startLayoutTranslate({ pageIndex }),
		[startLayoutTranslate],
	);

	const togglePageLayoutTranslate = useCallback(
		(pageIndex: number) => {
			const job = layoutTranslateJobRef.current;
			if (job.status === "waitingLayout") return cancelWaitingLayout();
			if (hiddenPageIndexes.has(pageIndex)) return revealPage(pageIndex);
			const items = job.items.filter((item) => item.pageIndex === pageIndex);
			const pending = hasPendingLayoutTranslateItems(items);
			const active = job.status === "running" || layoutTranslateQueued;
			const shared = sharedTranslateRef.current;
			if (!active && pending) return startPageLayoutTranslate(pageIndex);

			// A page click must never interrupt the rest of a document or a
			// shared job. Only finished pages can toggle during such a run.
			const protectedRun =
				(job.status === "running" && job.scope === "document") ||
				(shared && active);
			const translated = items.some((item) => item.translated?.trim());
			if (protectedRun && (pending || !translated)) return;
			if (
				!protectedRun &&
				!shared &&
				items.some((item) => item.status === "running")
			)
				return stopLayoutTranslate();
			if (!translated) return startPageLayoutTranslate(pageIndex);
			setHiddenPageIndexes((hidden) => new Set([...hidden, pageIndex]));
		},
		[
			hiddenPageIndexes,
			layoutTranslateQueued,
			revealPage,
			startPageLayoutTranslate,
			stopLayoutTranslate,
			cancelWaitingLayout,
		],
	);

	/**
	 * Retry the failed blocks of one page.
	 *
	 * The paragraph warning always retranslates: unlike the page-tag toggle it
	 * never hides a visible translation and never re-attaches to the finished
	 * document job. A run in flight already owns its retries, so a click then is
	 * ignored instead of cancelling it.
	 */
	const retryPageLayoutTranslate = useCallback(
		(pageIndex: number) => {
			const job = layoutTranslateJobRef.current;
			if (
				job.status === "running" ||
				job.status === "waitingLayout" ||
				layoutTranslateQueued
			)
				return;
			const pageItems = job.items.filter(
				(item) => item.pageIndex === pageIndex,
			);
			if (pageItems.some((item) => item.status === "running")) return;
			revealPage(pageIndex);
			startPageLayoutTranslate(pageIndex);
		},
		[layoutTranslateQueued, revealPage, startPageLayoutTranslate],
	);

	/** A retry keeps old text visible. Pending completion reuses finished
	 * blocks; full retranslation marks all blocks for a new request. */
	const retryDocument = useCallback(
		(job: LayoutTranslateJobState, mode: "pending" | "all") => {
			if (mode === "all" && canShareDocument) {
				startSharedDocumentTranslate(true);
				return;
			}
			if (job.status === "running" || job.status === "waitingLayout") return;
			if (mode === "pending" && layoutTranslateQueuedRef.current) return;
			const scopeIds = layoutTranslateScopeIds(job.items, mode === "pending");
			if (!scopeIds.length) return;
			if (canShareDocument) {
				// Claim the run synchronously so repeated gestures cannot queue it twice.
				layoutTranslateJobRef.current = { ...job, status: "running" };
				startSharedDocumentTranslate(false, scopeIds);
				return;
			}
			const ac = beginRun();
			progressFloorRef.current = 0;
			setPartialDialogOpen(false);
			setHiddenPageIndexes(new Set());
			setSourcePreparing(false);
			setCacheOnly(false);
			const cacheKey = job.cacheKey ?? currentLayoutTranslateCacheKey();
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
			layoutTranslateJobRef.current = running;
			setLayoutTranslateJob(running);
			void runLocalTranslate(ac, cacheKey, seed, {
				mode: "retry",
				snapshot: snapshotTranslatedItems(job.items),
			});
		},
		[
			beginRun,
			canShareDocument,
			runLocalTranslate,
			startSharedDocumentTranslate,
		],
	);
	beginPendingCompletionRef.current = (job) => retryDocument(job, "pending");

	const completeMissingLayoutTranslate = useCallback(() => {
		retryDocument(layoutTranslateJobRef.current, "pending");
	}, [retryDocument]);

	const retranslateAllLayoutTranslate = useCallback(() => {
		retryDocument(layoutTranslateJobRef.current, "all");
	}, [retryDocument]);

	/**
	 * Reading-view entry. A running, queued, or layout-wait job is left alone.
	 * `completePending` is the user gesture into 译文: after the cache paints,
	 * missing blocks are queued without a second click. Restore omits it.
	 */
	const ensureLayoutTranslate = useCallback(
		(options?: { completePending?: boolean }) => {
			const job = layoutTranslateJobRef.current;
			if (
				job.status === "running" ||
				job.status === "waitingLayout" ||
				layoutTranslateQueuedRef.current
			) {
				return;
			}
			startLayoutTranslate(options);
		},
		[startLayoutTranslate],
	);

	const reparseAndTranslateLayout = useCallback(() => {
		if (canShareDocument) startSharedDocumentTranslate(false, [], true);
		else notifyError(t("pdf.layoutTranslate.needLayout"));
	}, [canShareDocument, startSharedDocumentTranslate, t]);

	/**
	 * The main button owns original/translated switching. Pending gaps never
	 * make it translate again: completion and full retranslation live on the
	 * partial entry. Stopping keeps completed text and the next click hides it.
	 */
	/** Reading view: entering 译文 should reveal every page again. */
	const showLayoutTranslate = useCallback(() => {
		setHiddenPageIndexes(new Set());
	}, []);

	const toggleLayoutTranslate = useCallback(() => {
		if (layoutTranslateJob.status === "waitingLayout") {
			cancelWaitingLayout();
			return;
		}
		if (layoutTranslateJob.scope === "page") {
			startLayoutTranslate();
			return;
		}
		if (layoutTranslateJob.status === "running") {
			stopLayoutTranslate();
			return;
		}
		// The toolbar owns the whole document. A page-only run (or an idle
		// viewer) starts a document run, which is cache-first and therefore
		// reuses every block already in `layout-translate.json`.
		if (layoutTranslateJob.scope !== "document") {
			startLayoutTranslate();
			return;
		}
		// A real warning (failed blocks, or a completion run that left gaps)
		// deserves the summary card rather than silently hiding translated pages.
		const hasWarning =
			countPendingLayoutTranslateItems(layoutTranslateJob.items) > 0 &&
			(layoutTranslateJob.partialCompletionFailed ||
				layoutTranslateJob.items.some((item) => item.status === "error"));
		if (hasWarning) {
			setPartialDialogOpen(true);
			return;
		}
		if (hiddenPageIndexes.size > 0) {
			setHiddenPageIndexes(new Set());
			return;
		}
		if (layoutTranslateJob.items.some((item) => item.translated?.trim())) {
			setHiddenPageIndexes(
				new Set(layoutTranslateJob.items.map((item) => item.pageIndex)),
			);
			return;
		}
		startLayoutTranslate();
	}, [
		layoutTranslateJob,
		hiddenPageIndexes,
		startLayoutTranslate,
		stopLayoutTranslate,
		cancelWaitingLayout,
	]);

	// Abort bulk translate when switching documents.
	useEffect(() => {
		if (!docId) return;
		layoutTranslateRunEpochRef.current += 1;
		layoutTranslateAbortRef.current?.abort();
		layoutTranslateAbortRef.current = null;
		setSourcePreparing(false);
		setLayoutTranslateFailure(null);
		setHiddenPageIndexes(new Set());
		layoutTranslateWaitTargetRef.current = null;
		completePendingAfterLayoutRef.current = false;
		waitingAutoStartedRef.current = false;
		progressFloorRef.current = 0;
		setPartialDialogOpen(false);
		adoptedTranslation.current = null;
		layoutTranslateJobRef.current = EMPTY_LAYOUT_TRANSLATE_JOB;
		setLayoutTranslateJob(EMPTY_LAYOUT_TRANSLATE_JOB);
		sharedTranslateRef.current = null;
		layoutTranslateQueuedRef.current = false;
		setLayoutTranslateQueued(false);
		return () => {
			layoutTranslateRunEpochRef.current += 1;
			layoutTranslateAbortRef.current?.abort();
		};
	}, [docId]);

	useEffect(() => {
		if (translationPane || !paperAbsPath) return;
		if (!layoutTranslateJob.items.some((item) => item.translated?.trim()))
			return;
		comparisonTranslations.setState({
			[comparisonViewId]: {
				job: layoutTranslateJob,
				output: reflowReady ? reflowOutput : null,
			},
		});
	}, [
		comparisonViewId,
		translationPane,
		paperAbsPath,
		layoutTranslateJob,
		reflowOutput,
		reflowReady,
	]);

	useEffect(() => {
		if (translationPane) return;
		const viewId = stripEmbedPdfRevision(docId);
		return () => {
			comparisonTranslations.setState((sources) => {
				if (!(viewId in sources)) return sources;
				const next = { ...sources };
				delete next[viewId];
				return next;
			}, true);
		};
	}, [docId, translationPane]);

	useEffect(() => {
		if (!translationPane || !comparisonSource) return;
		if (layoutTranslateJobRef.current.status !== "idle") return;
		const { job: sourceJob, output } = comparisonSource;
		const items =
			sourceJob.status === "running"
				? resetRunningTranslateItems(sourceJob.items)
				: sourceJob.items;
		const job = layoutTranslateJobPatch({
			...sourceJob,
			items,
			status: hasPendingLayoutTranslateItems(items) ? "partial" : "done",
			fromCache: true,
		});
		adoptedTranslation.current = { job, output };
		layoutTranslateJobRef.current = job;
		setLayoutTranslateJob(job);
	}, [translationPane, comparisonSource]);

	// A cached layout is already ready for translation. Do not rely on the
	// Figures viewer's active-tab/capability gate or a future file-watch event
	// to publish it, especially after a remount or in a translation companion.
	useEffect(() => {
		if (layoutTranslateJob.status !== "waitingLayout" || !paperAbsPath) return;
		let cancelled = false;
		let ticket = 0;
		const load = async () => {
			const currentTicket = ++ticket;
			const cached = await readLayoutSidecar(paperAbsPath);
			if (cancelled || currentTicket !== ticket || !cached) return;
			// Legacy caches still need the viewer's text-layer enrichment.
			if (layoutSidecarNeedsTextLayer(cached)) return;
			if (cached.regions.length === 0) {
				// A verified empty parse is final once any reparse has settled.
				if (
					layoutTranslateWaitTargetRef.current &&
					!parsePendingForPaper &&
					layoutSidecarBlocksAnalysis(false, cached)
				) {
					cancelWaitingLayout();
					notifyError(t("pdf.layoutTranslate.noText"));
				}
				return;
			}
			setLayoutDocumentResult(
				buildLayoutDocumentResult(
					docId,
					mergeCaptionsIntoHosts(cached.regions),
					cached.regions,
				),
			);
		};
		const unsubscribe = subscribeLayoutSidecarWrite((path) => {
			if (
				normalizeLayoutPaperKey(path) === normalizeLayoutPaperKey(paperAbsPath)
			)
				void load();
		});
		void load();
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, [
		layoutTranslateJob.status,
		docId,
		paperAbsPath,
		parsePendingForPaper,
		cancelWaitingLayout,
		t,
	]);

	// A queued job starts the moment layout regions land (parse finished —
	// possibly in another tab via the sidecar file watcher).
	useEffect(() => {
		if (layoutTranslateJob.status !== "waitingLayout") return;
		if (!layoutRawRegions?.length) return;
		if (waitingAutoStartedRef.current) return;
		waitingAutoStartedRef.current = true;
		const target = layoutTranslateWaitTargetRef.current;
		layoutTranslateWaitTargetRef.current = null;
		const completePending = completePendingAfterLayoutRef.current;
		completePendingAfterLayoutRef.current = false;
		if (target?.mode === "page") startPageLayoutTranslate(target.pageIndex);
		else startLayoutTranslate({ completePending });
	}, [
		layoutTranslateJob.status,
		layoutRawRegions,
		startLayoutTranslate,
		startPageLayoutTranslate,
	]);

	// Edge-triggered parse-failure watch while queued: only tasks observed
	// queued/running during the wait may cancel it — finished rows stay visible
	// for a short window, so a level check would trip on a stale failure.
	useEffect(() => {
		if (layoutTranslateJob.status !== "waitingLayout") return;
		const fail = () => {
			notifyWarning(t("pdf.layoutTranslate.parseFailedWhileWaiting"), {
				id: layoutTranslateWaitToastIdRef.current,
			});
			cancelWaitingLayout();
		};
		const tracked = new Set<string>();
		const scanTasks = () => {
			for (const task of backgroundTasksStore.getState().tasks) {
				if (task.kind !== "layoutAnalyze" && task.kind !== "layoutRun")
					continue;
				if (!sameRelPaperPath(task.paperPath, paperRelPath)) continue;
				if (task.status === "queued" || task.status === "running") {
					tracked.add(task.id);
					continue;
				}
				if (
					tracked.has(task.id) &&
					(task.status === "failed" || task.status === "cancelled")
				) {
					fail();
					return;
				}
			}
		};
		const unsubTasks = backgroundTasksStore.subscribe(scanTasks);
		const unsubUi = layoutAnalysisStore.subscribe((s) => {
			if (s.ui.stage !== "error" && s.ui.stage !== "cancelled") return;
			const activeId = s.activeDocumentId;
			const sameView =
				activeId != null &&
				layoutSentenceScope(activeId) === layoutSentenceScope(docId);
			const activePaper = s.activePaperAbsPath;
			const samePaper =
				activePaper != null &&
				paperAbsPath != null &&
				normalizeLayoutPaperKey(activePaper) ===
					normalizeLayoutPaperKey(paperAbsPath);
			if (!sameView && !samePaper) return;
			fail();
		});
		scanTasks();
		return () => {
			unsubTasks();
			unsubUi();
		};
	}, [
		layoutTranslateJob.status,
		docId,
		paperAbsPath,
		paperRelPath,
		cancelWaitingLayout,
		t,
	]);

	// A translation pane must show the source pane's completed cache immediately;
	// it should not depend on starting a second translation job or on the source
	// pane's local React state. Cache hydrate is shared with `startLayoutTranslate`
	// so both modes agree on cached blocks and the remaining pending set.
	useEffect(() => {
		if (
			!translationPane ||
			!paperAbsPath ||
			(paperRelPath && vaultPath && !vaultPath.startsWith("remote:"))
		)
			return;
		// A manual run owns the items and preview preparation.
		if (
			layoutTranslateAbortRef.current ||
			adoptedTranslation.current?.job === layoutTranslateJobRef.current
		)
			return;
		let cancelled = false;
		const epoch = layoutTranslateRunEpochRef.current;
		const isStale = () =>
			cancelled || epoch !== layoutTranslateRunEpochRef.current;
		const cacheKey = currentLayoutTranslateCacheKey();
		void (async () => {
			const sidecar = await readLayoutTranslateSidecar(paperAbsPath, cacheKey);
			if (isStale() || !sidecar?.items.length) return;
			const savedLayout = await readLayoutSidecar(paperAbsPath);
			if (isStale()) return;
			let raw = layoutRawRegions;
			if (!raw?.length) {
				// The sidecar has no reference labels. Wait for layout semantics
				// before publishing old translations, including without a PDF engine.
				if (!savedLayout?.regions.length) return;
				raw = savedLayout.regions;
			}
			const preserved = preservedLayoutRegions(raw);
			// Paint the cached blocks before the region-prepare pass. Besides making
			// the pane visible sooner, this marks the job active so the pane's
			// auto-start cannot fire a second, network-backed job while preparing.
			const seededItems = sidecar.items
				.filter((item) => !isInsidePreservedRegion(item, raw, preserved))
				.map((item) => ({
					...item,
					status: "done" as const,
				}));
			if (layoutTranslateJobRef.current.items.length === 0) {
				setLayoutTranslateJob((prev) => ({
					...prev,
					status: "done",
					// Seed the document view from the available cached blocks.
					scope: "document",
					reflowPageOnly: false,
					fromCache: true,
					runScope: "initial",
					runScopeIds: seededItems.map((item) => item.id),
					items: seededItems,
					cacheKey,
					partialCompletionFailed: false,
					layoutWarnings: savedLayout?.source.completeness?.warnings ?? [],
					layoutPageCount: savedLayout?.source.completeness?.pageCount ?? null,
				}));
			}
			const seed = toLayoutTranslateItems(listTranslatableLayoutRegions(raw));
			const prepared = await prepareReflow(seed, undefined, raw);
			if (isStale()) return;
			// Disk writes are debounced. A repeated layout notification must not
			// replace freshly completed or retranslated blocks with an old sidecar.
			const cachedItems = applyLayoutTranslateSidecar(prepared, sidecar, {
				requireReflowSentencePairs: true,
			});
			const current = layoutTranslateJobRef.current;
			const hydration = hydrateLayoutTranslateItems(
				sameLayoutTranslateCacheIdentity(current.cacheKey, cacheKey)
					? reuseCompletedTranslateItems(cachedItems, current.items)
					: cachedItems,
				null,
			);
			if (!hydration.fromCache) {
				// The cache exists but no block matches the current layout/source.
				// Fall back to the normal first-translation flow.
				startLayoutTranslateRef.current();
				return;
			}
			// A real run started while preparing owns the visible state.
			if (isStale() || layoutTranslateJobRef.current.status === "running")
				return;
			setCacheOnly(true);
			setSourcePreparing(false);
			setLayoutTranslateJob((prev) => ({
				...prev,
				status: hydration.pendingRequired > 0 ? "partial" : "done",
				items: hydration.items,
				scope: "document",
				reflowPageOnly: false,
				fromCache: true,
				runScope: "initial",
				runScopeIds: layoutTranslateScopeIds(
					hydration.items,
					hydration.pendingRequired > 0,
				),
				cacheKey,
				partialCompletionFailed: false,
				layoutWarnings: savedLayout?.source.completeness?.warnings ?? [],
				layoutPageCount: savedLayout?.source.completeness?.pageCount ?? null,
			}));
		})().catch((error) => {
			if (!cancelled)
				notifyError(t("pdf.layoutTranslate.reflowFailed"), {
					description: errorText(error),
				});
		});
		return () => {
			cancelled = true;
		};
	}, [
		translationPane,
		paperAbsPath,
		paperRelPath,
		vaultPath,
		layoutRawRegions,
		prepareReflow,
		t,
	]);

	// Bucket once per job update (not per page); unchanged buckets keep their
	// previous array identity so memoized page overlays bail out while another
	// page streams.
	const layoutTranslateByPageRef = useRef<
		ReadonlyMap<number, readonly LayoutTranslateItem[]>
	>(new Map());
	const layoutTranslateItemsByPage = useMemo(() => {
		const grouped = groupLayoutTranslateItemsByPage(
			hiddenPageIndexes.size > 0
				? reflowItems.filter((item) => !hiddenPageIndexes.has(item.pageIndex))
				: reflowItems,
			layoutTranslateByPageRef.current,
		);
		layoutTranslateByPageRef.current = grouped;
		return grouped;
	}, [reflowItems, hiddenPageIndexes]);

	const layoutTranslateRunning = layoutTranslateJob.status === "running";
	const layoutTranslatePendingRequired = useMemo(
		() => countPendingLayoutTranslateItems(layoutTranslateJob.items),
		[layoutTranslateJob.items],
	);
	// Page-normalized: every page in the run weighs the same and advances by its
	// own settled blocks, so the text stage cannot step backwards. A
	// pending-completion run measures only the pages it is filling in.
	const textProgress = useMemo(
		() =>
			layoutTranslatePageProgress(
				layoutTranslateJob.items,
				layoutTranslateJob.runScope === "all" ||
					layoutTranslateJob.runScopeIds.length === 0
					? null
					: layoutTranslateJob.runScopeIds,
			),
		[
			layoutTranslateJob.items,
			layoutTranslateJob.runScope,
			layoutTranslateJob.runScopeIds,
		],
	);
	const hasTranslatedText = layoutTranslateJob.items.some(
		(item) => item.status === "done" && Boolean(item.translated?.trim()),
	);
	// Only blocks carrying extracted reflow IR can ever reach a translated page.
	// Without IR the final build is never enqueued, so waiting for it would pin
	// the meter at 99% forever after the text finished.
	const reflowPossible = layoutTranslateJob.items.some((item) =>
		Boolean(item.reflow),
	);
	// `reflowReady` stays false for the whole run, and also for the paint
	// before the final build flips `reflowBusy`. Hold the meter across that
	// paint so the rim does not unmount, freeze, and start over.
	const previewPending =
		!deferPdf &&
		reflowPossible &&
		hasTranslatedText &&
		!reflowReady &&
		(layoutTranslateRunning ||
			layoutTranslateJob.status === "done" ||
			layoutTranslateJob.status === "partial");
	// A failed final build stops page generation for good; retract the meter and
	// the in-page loading state instead of waiting for previews that never land.
	const finalReflowFailed =
		!layoutTranslateRunning && previewPending && reflowFinalFailed;
	// Text can settle before its translated page paints. Keep the paragraph-end
	// and per-page indicators up through that window; a cancelled run or a
	// failed final build retracts them, so nothing can spin forever.
	const pagesAwaitingPreview = useMemo(
		() =>
			layoutTranslatePagesAwaitingPreview(
				reflowItems,
				previewPending && !finalReflowFailed,
			),
		[reflowItems, previewPending, finalReflowFailed],
	);
	const layoutTranslatePageStateByPage = useMemo(
		() =>
			layoutTranslatePageStates(
				reflowItems,
				hiddenPageIndexes,
				pagesAwaitingPreview,
			),
		[reflowItems, hiddenPageIndexes, pagesAwaitingPreview],
	);
	// A cancelled run marks its unfinished blocks as settled, which would read as
	// 100% and linger a "complete" check; the meter must retract instead.
	const rawTranslateProgress =
		layoutTranslateJob.status === "cancelled"
			? null
			: layoutTranslateDisplayRatio(
					layoutTranslateRunning && sourcePreparing ? null : textProgress,
					(layoutTranslateRunning || previewPending) && !finalReflowFailed,
					reflowPages,
					cacheOnly,
				);
	// Never step back inside one run: see `progressFloorRef`.
	const layoutTranslateProgress =
		rawTranslateProgress == null
			? null
			: Math.max(progressFloorRef.current, rawTranslateProgress);
	progressFloorRef.current =
		layoutTranslateProgress ?? progressFloorRef.current;
	// Cached re-runs settle almost immediately, but the translated page only
	// paints once the final reflow build publishes its previews. Keep the
	// loading indicator up through that build instead of leaving a blank wait.
	const layoutTranslatePreparing =
		previewPending && !layoutTranslateRunning && !finalReflowFailed;
	// Typesetting counts the pages it lays out; translating counts the pages of
	// this run. Both totals are fixed before their stage starts.
	const layoutTranslatePageCounts = layoutTranslatePreparing
		? reflowPages
		: textProgress
			? { done: textProgress.pagesDone, total: textProgress.pagesTotal }
			: null;
	const layoutTranslateWaiting = layoutTranslateJob.status === "waitingLayout";
	const layoutTranslateActive =
		layoutTranslateRunning ||
		layoutTranslateJob.items.some(
			(item) => item.translated && !hiddenPageIndexes.has(item.pageIndex),
		);
	const layoutTranslateLabel = layoutTranslateWaiting
		? t("pdf.layoutTranslate.waiting")
		: layoutTranslateJob.scope === "page"
			? t("pdf.layoutTranslate.start")
			: layoutTranslateQueued
				? t("pdf.layoutTranslate.queued")
				: layoutTranslateRunning
					? t("pdf.layoutTranslate.stop")
					: hiddenPageIndexes.size > 0
						? t("pdf.layoutTranslate.show")
						: layoutTranslateJob.scope === "document" && layoutTranslateActive
							? t("pdf.layoutTranslate.hide")
							: t("pdf.layoutTranslate.start");

	// Keep the entry available while gaps remain, including during page building;
	// only an in-flight translation or layout wait temporarily hides it.
	// Page-only gaps remain recoverable from their page tag.
	// A host failure whose text repeats the partial summary stays on that summary.
	const layoutTranslateFailureDetail = useMemo(() => {
		if (!layoutTranslateFailure) return null;
		if (layoutTranslatePendingRequired <= 0) return layoutTranslateFailure;
		const echoed = i18n.t("app:tasks.layoutTranslatePartial", {
			translated: Math.max(
				0,
				layoutTranslateJob.items.length - layoutTranslatePendingRequired,
			),
			total: layoutTranslateJob.items.length,
			pending: layoutTranslatePendingRequired,
		});
		return layoutTranslateFailure === echoed ? null : layoutTranslateFailure;
	}, [
		layoutTranslateFailure,
		layoutTranslatePendingRequired,
		layoutTranslateJob.items.length,
	]);
	const layoutTranslatePartialVisible =
		layoutTranslateJob.scope === "document" &&
		(layoutTranslatePendingRequired > 0 ||
			layoutTranslateJob.layoutWarnings.length > 0 ||
			Boolean(layoutTranslateFailureDetail)) &&
		!layoutTranslateRunning &&
		!layoutTranslateWaiting;

	const partialPageRange = useMemo(
		() => layoutTranslatePendingPageRange(layoutTranslateJob.items),
		[layoutTranslateJob.items],
	);
	const { layoutWarningPages, layoutWarningPageCount } = useMemo(() => {
		const pages = [
			...new Set(
				layoutTranslateJob.layoutWarnings.flatMap((warning) => warning.pages),
			),
		];
		return {
			layoutWarningPages: formatLayoutPageRanges(pages),
			layoutWarningPageCount: pages.length,
		};
	}, [layoutTranslateJob.layoutWarnings]);
	const translatedPageCount = useMemo(
		() =>
			new Set(
				layoutTranslateJob.items
					.filter((item) => item.translated?.trim())
					.map((item) => item.pageIndex),
			).size,
		[layoutTranslateJob.items],
	);
	const layoutTranslateTranslatedCount = Math.max(
		0,
		layoutTranslateJob.items.length - layoutTranslatePendingRequired,
	);
	const layoutTranslatePartial = useMemo<PdfLayoutTranslatePartial>(
		() => ({
			pendingRequired: layoutTranslatePendingRequired,
			translatedCount: layoutTranslateTranslatedCount,
			totalCount: layoutTranslateJob.items.length,
			pageRange: partialPageRange,
			visible: layoutTranslatePartialVisible,
			open: partialDialogOpen,
			completionFailed: layoutTranslateJob.partialCompletionFailed,
			failureMessage: layoutTranslateFailureDetail,
			layoutWarningPages: layoutWarningPages || null,
			layoutWarningCount: layoutWarningPageCount,
			layoutPageCount: layoutTranslateJob.layoutPageCount,
			translatedPageCount,
			onOpenChange: setPartialDialogOpen,
			onCompleteMissing: completeMissingLayoutTranslate,
			onRetranslateAll: retranslateAllLayoutTranslate,
			onReparseAndTranslate: reparseAndTranslateLayout,
		}),
		[
			layoutTranslatePendingRequired,
			layoutTranslateTranslatedCount,
			layoutTranslateJob.items.length,
			partialPageRange,
			layoutWarningPages,
			layoutWarningPageCount,
			layoutTranslateJob.layoutPageCount,
			translatedPageCount,
			layoutTranslatePartialVisible,
			partialDialogOpen,
			layoutTranslateJob.partialCompletionFailed,
			layoutTranslateFailureDetail,
			completeMissingLayoutTranslate,
			retranslateAllLayoutTranslate,
			reparseAndTranslateLayout,
		],
	);

	return {
		reflowBusy,
		reflowReady,
		reflowOutput: reflowOutput ?? adoptedOutput,
		exportTranslatedPdf,
		layoutTranslateItemsByPage,
		layoutTranslatePageStateByPage,
		layoutTranslateRunning,
		layoutTranslatePreparing,
		layoutTranslateWaiting,
		layoutTranslateQueued,
		layoutTranslateActive,
		layoutTranslateLabel,
		layoutTranslatePendingRequired,
		layoutTranslateFromCache: layoutTranslateJob.fromCache,
		layoutTranslateStatus: layoutTranslateJob.status,
		layoutTranslatePartial,
		retryReflow,
		layoutTranslateProgress,
		layoutTranslatePageCounts,
		toggleLayoutTranslate,
		/**
		 * Start (or re-attach to) the cache-first document translation without
		 * toggling visibility. The reading-view switch uses this when the reader
		 * explicitly asks for the translated view.
		 */
		ensureLayoutTranslate,
		showLayoutTranslate,
		cancelLayoutTranslate,
		togglePageLayoutTranslate,
		retryPageLayoutTranslate,
	};
}
