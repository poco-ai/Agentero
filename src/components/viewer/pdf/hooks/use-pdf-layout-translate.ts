/**
 * Translation view state for the PDF toolbar and page tags. Paper-wide work is
 * owned by JobCenter; viewers subscribe without owning its lifetime. Loose PDF
 * and standalone page runs use a local abort controller.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useStore } from "zustand";
import { useSettings } from "@/hooks/use-app-stores";
import appI18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { backgroundTasksStore } from "@/lib/jobs/background-tasks";
import { stripEmbedPdfRevision } from "@/lib/pdf/document-id";
import {
	adjacentContinuationContextRegions,
	countPendingLayoutTranslateItems,
	currentLayoutTranslateCacheKey,
	enqueuePaperLayoutAnalysis,
	flushLayoutTranslateSidecar,
	groupLayoutTranslateItemsByPage,
	hasPendingLayoutTranslateItems,
	hydrateLayoutTranslateItems,
	type LayoutTranslateCacheKey,
	type LayoutTranslateItem,
	type LayoutTranslateJobStatus,
	layoutAnalysisStore,
	layoutTranslateSidecarCacheKey,
	listTranslatableLayoutRegions,
	normalizeLayoutPaperKey,
	type PdfLayoutRegion,
	persistLayoutTranslateSidecarBestEffort,
	readLayoutTranslateSidecar,
	runLayoutRegionTranslate,
	sameLayoutTranslateCacheKey,
	sameLayoutTranslateLanguage,
	toLayoutTranslateItems,
} from "@/lib/pdf/layout";
import {
	type ComparisonTranslation,
	clearComparisonTranslation,
	comparisonTranslationsStore,
	EMPTY_LAYOUT_TRANSLATE_JOB,
	type LayoutTranslateJobState,
	publishComparisonTranslation,
} from "@/lib/pdf/layout/comparison-translations-store";
import type { LayoutTranslateWriteOptions } from "@/lib/pdf/layout/layout-translate";
import {
	type LayoutTranslatePageState,
	layoutTranslatePageProgress,
} from "@/lib/pdf/layout/layout-translate-progress";
import {
	buildAdoptedComparisonJob,
	buildCompactMetadataJobState,
	buildRetrySeedAndJob,
	buildSharedSnapshotJobState,
	cancelPaperLayoutTranslateTasks,
	createTranslatePublishCoalescer,
	deriveLayoutTranslateMetrics,
	type InitialRun,
	type LayoutTranslateWaitTarget,
	layoutTranslateJobPatch,
	layoutTranslateScopeIds,
	mergeTranslatePageItems,
	type RetryRun,
	resetRunningTranslateItems,
	restoreTranslatedItems,
	reuseCompletedTranslateItems,
	sameLayoutTranslateCacheIdentity,
	settleRetry,
	snapshotTranslatedItems,
	tryHydrateCachedDocumentTranslation,
	withPageItems,
} from "@/lib/pdf/layout/translation-coordinator";
import {
	matchesLayoutTask,
	observeDocumentTranslation,
	restoreTranslationPane,
	watchLayoutFailure,
	watchLayoutSidecar,
} from "@/lib/pdf/layout/translation-observer";
import { captureLayoutTarget } from "@/lib/pdf/layout/write-target";
import { notifyError, notifyWarning } from "@/lib/platform/notify";
import { displayTranslateError } from "@/lib/translate";
import { type ReflowContext, usePdfReflow } from "./use-pdf-reflow";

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
	/** Start in-viewer layout analysis when translating a loose/attachment PDF with no layout yet. */
	onRequestLayout?: () => void;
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
	/** True when cached items match active languages but come from another service. */
	staleProvider?: boolean;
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
	/** True while a full retranslation runs in the background over retained text. */
	layoutTranslateRetranslating: boolean;
	/** Non-destructive retranslate trigger shown when provider/service changed. */
	retranslateWithCurrent?: () => void;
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
	onRequestLayout,
}: UsePdfLayoutTranslateOptions): PdfLayoutTranslate {
	const { t, i18n } = useTranslation("viewer");
	const translateSettings = useSettings((s) => s.translate);
	const activeCacheKey = useMemo(() => {
		void translateSettings;
		void i18n.language;
		return currentLayoutTranslateCacheKey();
	}, [translateSettings, i18n.language]);
	const [sourcePreparing, setSourcePreparing] = useState(false);
	const [cacheOnly, setCacheOnly] = useState(false);
	const [layoutTranslateQueued, setLayoutTranslateQueued] = useState(false);
	const sharedTranslateRef = useRef<ReturnType<
		typeof observeDocumentTranslation
	> | null>(null);
	const [layoutTranslateJob, setLayoutTranslateJob] =
		useState<LayoutTranslateJobState>(EMPTY_LAYOUT_TRANSLATE_JOB);
	const comparisonSource = useStore(comparisonTranslationsStore, (sources) =>
		translationSourceId ? sources[translationSourceId] : undefined,
	);
	const adoptedTranslation = useRef<ComparisonTranslation | null>(null);
	const layoutTranslateJobRef = useRef(layoutTranslateJob);
	layoutTranslateJobRef.current = layoutTranslateJob;
	const layoutTranslateQueuedRef = useRef(layoutTranslateQueued);
	layoutTranslateQueuedRef.current = layoutTranslateQueued;
	const completePendingAfterLayoutRef = useRef(false);
	const beginPendingCompletionRef = useRef<
		(job: LayoutTranslateJobState) => void
	>(() => {});
	const [partialDialogOpen, setPartialDialogOpen] = useState(false);
	const [layoutTranslateFailure, setLayoutTranslateFailure] = useState<
		string | null
	>(null);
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
		layoutTranslateJob.status === "running" &&
			!layoutTranslateJob.retranslating,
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
	const cancelReflowBuildRef = useRef(cancelReflowBuild);
	cancelReflowBuildRef.current = cancelReflowBuild;
	const layoutTranslateRunEpochRef = useRef(0);
	const progressFloorRef = useRef(0);
	const layoutTranslateWaitTargetRef = useRef<LayoutTranslateWaitTarget | null>(
		null,
	);
	const waitingAutoStartedRef = useRef(false);
	const layoutTranslateWaitToastIdRef = useRef(
		`layout-translate-wait:${docId}`,
	);
	layoutTranslateWaitToastIdRef.current = `layout-translate-wait:${docId}`;

	const layoutJobPending = useStore(backgroundTasksStore, (s) =>
		s.tasks.some(
			(task) =>
				(task.status === "queued" || task.status === "running") &&
				matchesLayoutTask(task, vaultPath, paperRelPath),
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
		sharedTranslateRef.current?.cancel();
		sharedTranslateRef.current = null;
		setLayoutTranslateQueued(false);
		layoutTranslateQueuedRef.current = false;
		layoutTranslateAbortRef.current?.abort();
		layoutTranslateAbortRef.current = null;
		setSourcePreparing(false);
		setPartialDialogOpen(false);
		setLayoutTranslateJob((prev) => {
			if (prev.status !== "running") return prev;
			if (prev.retranslating) {
				const next: LayoutTranslateJobState = {
					...prev,
					status: hasPendingLayoutTranslateItems(prev.items)
						? "partial"
						: "done",
					retranslating: false,
					retranslateProgress: null,
					retranslatePages: null,
					partialCompletionFailed: false,
				};
				layoutTranslateJobRef.current = next;
				return next;
			}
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
		cancelReflowBuildRef.current();
		setLayoutTranslateJob((prev) =>
			prev.status === "done" || prev.status === "partial"
				? { ...prev, status: "cancelled" }
				: prev,
		);
	}, []);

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

	const cancelLayoutTranslate = useCallback(
		(options?: { stopTypeset?: boolean }) => {
			if (layoutTranslateWaitTargetRef.current) cancelWaitingLayout();
			stopLayoutTranslate(options?.stopTypeset ?? false);
			cancelPaperLayoutTranslateTasks(vaultPath, paperRelPath);
		},
		[cancelWaitingLayout, vaultPath, paperRelPath, stopLayoutTranslate],
	);

	const enterWaitingLayout = useCallback(
		(target: LayoutTranslateWaitTarget) => {
			if (target.mode === "page") completePendingAfterLayoutRef.current = false;
			layoutTranslateWaitTargetRef.current = target;
			if (paperAbsPath) {
				enqueuePaperLayoutAnalysis({
					paperAbsPath,
					focus: true,
					onError: (error) => {
						if (layoutTranslateWaitTargetRef.current !== target) return;
						cancelWaitingLayout();
						notifyError(displayTranslateError(errorText(error)));
					},
				});
			} else if (!parsePendingForPaper) {
				if (onRequestLayout) {
					onRequestLayout();
				} else {
					notifyError(t("pdf.layoutTranslate.needLayout"));
					return;
				}
			}
			waitingAutoStartedRef.current = false;
			setLayoutTranslateJob((prev) => {
				const next = { ...prev, status: "waitingLayout" as const };
				layoutTranslateJobRef.current = next;
				return next;
			});
		},
		[
			parsePendingForPaper,
			paperAbsPath,
			onRequestLayout,
			cancelWaitingLayout,
			t,
		],
	);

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
			const observer = observeDocumentTranslation({
				vaultPath,
				paperRelPath,
				paperAbsPath,
				start,
				force,
				forceLayout: reanalyzeLayout,
				complete: runScopeIds.length > 0,
				signal: ac.signal,
				layoutRawRegions,
				prepareReflow,
				onStatus(job) {
					setLayoutTranslateQueued(job.state === "queued");
					setLayoutTranslateFailure(
						job.state === "failed" ? job.error?.trim() || null : null,
					);
				},
				onMetadata(job, meta) {
					setSourcePreparing(
						!meta?.retranslating &&
							(job.state === "running" || job.state === "queued"),
					);
					setLayoutTranslateJob((prev) =>
						buildCompactMetadataJobState(prev, job, mode, meta),
					);
				},
				onSnapshot(job, snapshot, prepared) {
					setSourcePreparing(false);
					setLayoutTranslateQueued(job.state === "queued");
					setCacheOnly(snapshot.cacheOnly ?? false);
					setLayoutTranslateJob((prev) =>
						buildSharedSnapshotJobState(
							prev,
							job,
							snapshot,
							prepared,
							mode,
							runScopeIds,
						),
					);
				},
				onError(error) {
					notifyError(t("pdf.layoutTranslate.reflowFailed"), {
						description: errorText(error),
					});
				},
			});
			sharedTranslateRef.current = observer;
			let attached = false;
			try {
				attached = await observer.attached;
				return attached;
			} finally {
				if (!attached && sharedTranslateRef.current === observer)
					sharedTranslateRef.current = null;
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
			const hasRetained = layoutTranslateJobRef.current.items.some((item) =>
				Boolean(item.translated?.trim()),
			);
			const stagedRetranslate = force && hasRetained;
			progressFloorRef.current = 0;
			setHiddenPageIndexes(new Set());
			setPartialDialogOpen(false);
			if (stagedRetranslate) setLayoutTranslateFailure(null);
			setSourcePreparing(!stagedRetranslate);
			setLayoutTranslateQueued(false);
			layoutTranslateQueuedRef.current = false;
			sharedTranslateRef.current = null;
			setLayoutTranslateJob((prev) => {
				const next: LayoutTranslateJobState = {
					...prev,
					scope: "document" as const,
					reflowPageOnly: false,
					status: "running" as const,
					...(stagedRetranslate
						? {
								retranslating: true,
								retranslateProgress: null,
								retranslatePages: null,
								partialCompletionFailed: false,
							}
						: {}),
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
				if (!force && runScopeIds.length === 0 && !reanalyzeLayout) {
					const cached = await tryHydrateCachedDocumentTranslation({
						vaultPath,
						docId,
						paperAbsPath,
						paperRelPath,
						layoutRawRegions,
						cacheKey: currentLayoutTranslateCacheKey(),
						currentJob: layoutTranslateJobRef.current,
						completePending,
						signal: ac.signal,
						prepareReflow,
					});
					if (ac.signal.aborted) return;
					if (cached.hit) {
						setCacheOnly(true);
						setSourcePreparing(false);
						layoutTranslateJobRef.current = cached.painted;
						setLayoutTranslateJob(cached.painted);
						if (
							!cached.staleProvider &&
							completePending &&
							cached.pendingRequired > 0 &&
							!ac.signal.aborted
						) {
							beginPendingCompletionRef.current(cached.painted);
						}
						if (layoutTranslateAbortRef.current === ac)
							layoutTranslateAbortRef.current = null;
						return;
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
					const next: LayoutTranslateJobState = prev.retranslating
						? {
								...prev,
								status: hasPendingLayoutTranslateItems(prev.items)
									? "partial"
									: "done",
								retranslating: false,
								retranslateProgress: null,
								retranslatePages: null,
							}
						: { ...prev, status: "partial" as const };
					layoutTranslateJobRef.current = next;
					return next;
				});
				notifyError(displayTranslateError(errorText(error)));
			});
		},
		[
			attachSharedTranslate,
			vaultPath,
			beginRun,
			paperAbsPath,
			paperRelPath,
			layoutRawRegions,
			docId,
			prepareReflow,
		],
	);

	const prepareLocalRun = useCallback(
		async (
			ac: AbortController,
			cacheKey: LayoutTranslateCacheKey,
			seed: LayoutTranslateItem[],
			run: InitialRun,
			contextItems?: readonly LayoutTranslateItem[],
		) => {
			const sidecar = await readLayoutTranslateSidecar(paperAbsPath, cacheKey, {
				matchLanguageOnly: true,
			});
			if (ac.signal.aborted) return null;
			const sidecarKey = sidecar?.source
				? layoutTranslateSidecarCacheKey(sidecar)
				: cacheKey;
			const sameProvider = sameLayoutTranslateCacheKey(sidecarKey, cacheKey);
			const prepared = await prepareReflow(seed, ac.signal);
			if (ac.signal.aborted) return null;
			setSourcePreparing(false);
			const hydration = hydrateLayoutTranslateItems(
				reuseCompletedTranslateItems(
					prepared,
					sameProvider ? run.previous : [],
				),
				sidecar,
				{ requireReflowSentencePairs: true, contextItems },
			);
			const { items, fromCache, pendingRequired } = hydration;
			if (run.mode === "page") {
				const needsRun = hasPendingLayoutTranslateItems(items);
				const crossProviderPage = fromCache && !sameProvider;
				setCacheOnly(!needsRun);
				setLayoutTranslateJob((prev) => {
					const next = withPageItems(prev, run.pageIndex, items, needsRun);
					return crossProviderPage ? { ...next, cacheKey: sidecarKey } : next;
				});
				if (!needsRun) return null;
				return {
					items,
					writeKey: crossProviderPage ? { ...cacheKey, mixed: true } : cacheKey,
					retainedIds: crossProviderPage
						? new Set(
								items
									.filter((item) => Boolean(item.translated?.trim()))
									.map((item) => item.id),
							)
						: undefined,
				};
			}
			setCacheOnly(fromCache);
			const painted: LayoutTranslateJobState = {
				...layoutTranslateJobRef.current,
				status: !fromCache ? "running" : pendingRequired ? "partial" : "done",
				items,
				cacheKey: fromCache && !sameProvider ? sidecarKey : cacheKey,
				fromCache,
				runScopeIds: items.map((item) => item.id),
			};
			layoutTranslateJobRef.current = painted;
			setLayoutTranslateJob(painted);
			if (!fromCache) return { items, writeKey: cacheKey };
			if (sameProvider && run.completePending && pendingRequired > 0)
				beginPendingCompletionRef.current(painted);
			return null;
		},
		[paperAbsPath, prepareReflow],
	);

	const runLocalTranslate = useCallback(
		async (
			ac: AbortController,
			cacheKey: LayoutTranslateCacheKey,
			seed: LayoutTranslateItem[],
			run: InitialRun | RetryRun,
			contextItems?: readonly LayoutTranslateItem[],
		) => {
			const current = () =>
				!ac.signal.aborted && layoutTranslateAbortRef.current === ac;
			const page = run.mode === "page" ? run.pageIndex : null;
			const writeOptions: LayoutTranslateWriteOptions = {
				documentIds: run.mode === "page" ? run.documentIds : undefined,
				signal: ac.signal,
				preserveExisting:
					page !== null ||
					(run.mode === "retry" && Boolean(run.preserveExisting)),
			};
			const stagedRetry = run.mode === "retry" && Boolean(run.staged);
			let effectiveWriteKey = cacheKey;
			let pageRetainedIds: ReadonlySet<string> | undefined;
			const hasNewBeyondRetained = (
				list: readonly LayoutTranslateItem[],
				retained: ReadonlySet<string> | ReadonlyMap<string, unknown>,
			) =>
				list.some(
					(item) =>
						item.status === "done" &&
						Boolean(item.translated?.trim()) &&
						!retained.has(item.id),
				);
			const publishes = createTranslatePublishCoalescer((next) => {
				if (!current()) return;
				if (stagedRetry) {
					const tp = layoutTranslatePageProgress(next, null);
					setLayoutTranslateJob((prev) => ({
						...prev,
						status: prev.retranslating ? "running" : prev.status,
						retranslateProgress: tp ? tp.ratio * 0.7 : null,
						retranslatePages: tp
							? { done: tp.pagesDone, total: tp.pagesTotal }
							: null,
					}));
					return;
				}
				if (
					run.mode !== "retry" &&
					(!pageRetainedIds || hasNewBeyondRetained(next, pageRetainedIds))
				)
					persistLayoutTranslateSidecarBestEffort(
						paperAbsPath,
						effectiveWriteKey,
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
				let items: LayoutTranslateItem[] | null;
				if (run.mode !== "retry") {
					const prepared = await prepareLocalRun(
						ac,
						cacheKey,
						seed,
						run,
						contextItems,
					);
					items = prepared?.items ?? null;
					if (prepared) {
						effectiveWriteKey = prepared.writeKey;
						pageRetainedIds = prepared.retainedIds;
					}
				} else {
					items = seed;
				}
				if (!items || !current()) return;
				const final = await runLayoutRegionTranslate({
					items,
					contextItems,
					signal: ac.signal,
					paperKey,
					vaultPath,
					onUpdate: (next) => {
						if (current()) publishes.push(next);
					},
				});
				if (!current()) return;
				publishes.cancel();
				if (stagedRetry) {
					if (hasPendingLayoutTranslateItems(final)) {
						const firstError = final.find(
							(item) => item.status === "error" && item.error,
						);
						const pending = countPendingLayoutTranslateItems(final);
						const translated = Math.max(0, final.length - pending);
						const message =
							translated === 0 && firstError?.error
								? displayTranslateError(firstError.error)
								: appI18n.t("app:tasks.layoutTranslatePartial", {
										translated,
										total: final.length,
										pending,
									});
						setLayoutTranslateFailure(message);
						setLayoutTranslateJob((prev) => ({
							...prev,
							status: hasPendingLayoutTranslateItems(prev.items)
								? "partial"
								: "done",
							retranslating: false,
							retranslateProgress: null,
							retranslatePages: null,
							partialCompletionFailed: true,
						}));
						return;
					}
					await flushLayoutTranslateSidecar(paperAbsPath, cacheKey, final, {
						...writeOptions,
						preserveExisting: false,
					});
					if (!current()) return;
					setLayoutTranslateFailure(null);
					setLayoutTranslateJob((prev) => ({
						...prev,
						status: "done",
						items: final,
						cacheKey,
						retranslating: false,
						retranslateProgress: null,
						retranslatePages: null,
						partialCompletionFailed: false,
					}));
					return;
				}
				const settled =
					run.mode === "retry"
						? restoreTranslatedItems(final, run.snapshot)
						: final;
				const newlyTranslated =
					run.mode === "retry" && run.retainedCacheKey
						? hasNewBeyondRetained(settled, run.snapshot)
						: pageRetainedIds
							? hasNewBeyondRetained(settled, pageRetainedIds)
							: true;
				if (newlyTranslated) {
					await flushLayoutTranslateSidecar(
						paperAbsPath,
						effectiveWriteKey,
						settled,
						writeOptions,
					);
				}
				if (!current()) return;
				setLayoutTranslateJob((prev) => {
					if (page !== null) {
						const next = withPageItems(prev, page, settled, false);
						return newlyTranslated
							? { ...next, cacheKey: effectiveWriteKey }
							: next;
					}
					if (run.mode === "retry") {
						const next = settleRetry(prev, settled, false);
						return {
							...next,
							cacheKey: newlyTranslated
								? effectiveWriteKey
								: (run.retainedCacheKey ?? next.cacheKey),
						};
					}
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
				const message = displayTranslateError(errorText(error));
				if (stagedRetry) {
					setLayoutTranslateFailure(message);
					setLayoutTranslateJob((prev) => ({
						...prev,
						status: hasPendingLayoutTranslateItems(prev.items)
							? "partial"
							: "done",
						retranslating: false,
						retranslateProgress: null,
						retranslatePages: null,
					}));
					notifyError(message);
					return;
				}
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
				notifyError(message);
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
			const contextItems =
				pageIndex === undefined
					? undefined
					: toLayoutTranslateItems(
							adjacentContinuationContextRegions(regions, pageIndex),
						);
			void runLocalTranslate(
				ac,
				cacheKey,
				seed,
				{
					mode: "page",
					pageIndex,
					documentIds: regions.map((r) => r.id),
					previous,
				},
				contextItems,
			);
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

	const retryDocument = useCallback(
		(job: LayoutTranslateJobState, mode: "pending" | "all") => {
			if (mode === "all" && canShareDocument) {
				startSharedDocumentTranslate(true);
				return;
			}
			if (job.status === "running" || job.status === "waitingLayout") return;
			if (mode === "pending" && layoutTranslateQueuedRef.current) return;
			const targetCacheKey = currentLayoutTranslateCacheKey();
			if (
				mode === "pending" &&
				job.cacheKey &&
				!sameLayoutTranslateLanguage(job.cacheKey, targetCacheKey)
			) {
				startLayoutTranslate();
				return;
			}
			const scopeIds = layoutTranslateScopeIds(job.items, mode === "pending");
			if (!scopeIds.length) return;
			if (canShareDocument) {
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
			const hasRetained = job.items.some((item) =>
				Boolean(item.translated?.trim()),
			);
			if (mode === "all" && hasRetained) {
				setLayoutTranslateFailure(null);
				const seed = job.items.map((item) => ({
					...item,
					status: "pending" as const,
					error: undefined,
				}));
				const running: LayoutTranslateJobState = {
					...job,
					status: "running",
					scope: "document",
					reflowPageOnly: false,
					runScope: "all",
					runScopeIds: [],
					retranslating: true,
					retranslateProgress: 0,
					retranslatePages: null,
					partialCompletionFailed: false,
				};
				layoutTranslateJobRef.current = running;
				setLayoutTranslateJob(running);
				void runLocalTranslate(ac, targetCacheKey, seed, {
					mode: "retry",
					snapshot: snapshotTranslatedItems(job.items),
					staged: true,
				});
				return;
			}
			const crossProviderPending =
				mode === "pending" &&
				hasRetained &&
				job.cacheKey !== null &&
				sameLayoutTranslateLanguage(job.cacheKey, targetCacheKey) &&
				!sameLayoutTranslateCacheKey(job.cacheKey, targetCacheKey);
			const cacheKey: LayoutTranslateCacheKey =
				mode === "all"
					? targetCacheKey
					: crossProviderPending
						? { ...targetCacheKey, mixed: true }
						: (job.cacheKey ?? targetCacheKey);
			const { seed, running } = buildRetrySeedAndJob(
				job,
				mode,
				crossProviderPending && job.cacheKey ? job.cacheKey : cacheKey,
				scopeIds,
			);
			layoutTranslateJobRef.current = running;
			setLayoutTranslateJob(running);
			void runLocalTranslate(ac, cacheKey, seed, {
				mode: "retry",
				snapshot: snapshotTranslatedItems(job.items),
				preserveExisting: mode === "pending",
				retainedCacheKey:
					crossProviderPending && job.cacheKey ? job.cacheKey : undefined,
			});
		},
		[
			beginRun,
			canShareDocument,
			runLocalTranslate,
			startLayoutTranslate,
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
		if (layoutTranslateJob.scope !== "document") {
			startLayoutTranslate();
			return;
		}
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
		if (translationPane || (!paperAbsPath && !paperKey)) return;
		if (!layoutTranslateJob.items.some((item) => item.translated?.trim()))
			return;
		publishComparisonTranslation(comparisonViewId, {
			job: layoutTranslateJob,
			output: reflowReady ? reflowOutput : null,
		});
	}, [
		comparisonViewId,
		translationPane,
		paperAbsPath,
		paperKey,
		layoutTranslateJob,
		reflowOutput,
		reflowReady,
	]);

	useEffect(() => {
		if (translationPane) return;
		const viewId = stripEmbedPdfRevision(docId);
		return () => {
			clearComparisonTranslation(viewId);
		};
	}, [docId, translationPane]);

	useEffect(() => {
		if (!translationPane || !comparisonSource) return;
		if (layoutTranslateJobRef.current.status !== "idle") return;
		const job = buildAdoptedComparisonJob(comparisonSource.job);
		adoptedTranslation.current = { job, output: comparisonSource.output };
		layoutTranslateJobRef.current = job;
		setLayoutTranslateJob(job);
	}, [translationPane, comparisonSource]);

	useEffect(() => {
		if (layoutTranslateJob.status !== "waitingLayout" || !paperAbsPath) return;
		return watchLayoutSidecar(docId, paperAbsPath, () => {
			if (!layoutTranslateWaitTargetRef.current || parsePendingForPaper) return;
			cancelWaitingLayout();
			notifyError(t("pdf.layoutTranslate.noText"));
		});
	}, [
		layoutTranslateJob.status,
		docId,
		paperAbsPath,
		parsePendingForPaper,
		cancelWaitingLayout,
		t,
	]);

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

	useEffect(() => {
		if (layoutTranslateJob.status !== "waitingLayout") return;
		const fail = () => {
			notifyWarning(t("pdf.layoutTranslate.parseFailedWhileWaiting"), {
				id: layoutTranslateWaitToastIdRef.current,
			});
			cancelWaitingLayout();
		};
		return watchLayoutFailure(
			docId,
			paperAbsPath,
			paperRelPath,
			vaultPath,
			fail,
		);
	}, [
		layoutTranslateJob.status,
		docId,
		paperAbsPath,
		paperRelPath,
		vaultPath,
		cancelWaitingLayout,
		t,
	]);

	useEffect(() => {
		if (
			!translationPane ||
			!paperAbsPath ||
			(paperRelPath && vaultPath && !vaultPath.startsWith("remote:"))
		)
			return;
		if (
			layoutTranslateAbortRef.current ||
			adoptedTranslation.current?.job === layoutTranslateJobRef.current
		)
			return;
		const epoch = layoutTranslateRunEpochRef.current;
		const ac = new AbortController();
		void restoreTranslationPane({
			paperAbsPath,
			layoutRawRegions,
			prepareReflow,
			signal: ac.signal,
			current: () => layoutTranslateJobRef.current,
			isStale: () =>
				ac.signal.aborted || epoch !== layoutTranslateRunEpochRef.current,
			onMiss: () => startLayoutTranslateRef.current(),
			onResult: (patch, ready) => {
				if (ready) {
					setCacheOnly(true);
					setSourcePreparing(false);
				}
				setLayoutTranslateJob((prev) => ({ ...prev, ...patch }));
			},
		}).catch((error) => {
			if (!ac.signal.aborted && epoch === layoutTranslateRunEpochRef.current)
				notifyError(t("pdf.layoutTranslate.reflowFailed"), {
					description: errorText(error),
				});
		});
		return () => ac.abort();
	}, [
		translationPane,
		paperAbsPath,
		paperRelPath,
		vaultPath,
		layoutRawRegions,
		prepareReflow,
		t,
	]);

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

	const metrics = useMemo(
		() =>
			deriveLayoutTranslateMetrics({
				job: layoutTranslateJob,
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
			}),
		[
			layoutTranslateJob,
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
		],
	);

	const layoutTranslateProgress =
		metrics.rawTranslateProgress == null
			? null
			: Math.max(progressFloorRef.current, metrics.rawTranslateProgress);
	progressFloorRef.current =
		layoutTranslateProgress ?? progressFloorRef.current;

	const layoutTranslateLabel = t(metrics.layoutTranslateLabelKey);
	const hasTranslatedText = layoutTranslateJob.items.some((item) =>
		Boolean(item.translated?.trim()),
	);
	const staleProvider = Boolean(
		layoutTranslateJob.scope === "document" &&
			!metrics.layoutTranslateRunning &&
			!metrics.layoutTranslateWaiting &&
			!layoutTranslateQueued &&
			layoutTranslateJob.cacheKey &&
			hasTranslatedText &&
			sameLayoutTranslateLanguage(
				layoutTranslateJob.cacheKey,
				activeCacheKey,
			) &&
			!sameLayoutTranslateCacheKey(layoutTranslateJob.cacheKey, activeCacheKey),
	);

	const layoutTranslatePartial = useMemo<PdfLayoutTranslatePartial>(
		() => ({
			pendingRequired: metrics.layoutTranslatePendingRequired,
			translatedCount: metrics.layoutTranslateTranslatedCount,
			totalCount: layoutTranslateJob.items.length,
			pageRange: metrics.partialPageRange,
			visible: metrics.layoutTranslatePartialVisible,
			open: partialDialogOpen,
			completionFailed: layoutTranslateJob.partialCompletionFailed,
			failureMessage: metrics.layoutTranslateFailureDetail,
			layoutWarningPages: metrics.layoutWarningPages || null,
			layoutWarningCount: metrics.layoutWarningPageCount,
			layoutPageCount: layoutTranslateJob.layoutPageCount,
			translatedPageCount: metrics.translatedPageCount,
			onOpenChange: setPartialDialogOpen,
			staleProvider,
			onCompleteMissing: completeMissingLayoutTranslate,
			onRetranslateAll: retranslateAllLayoutTranslate,
			onReparseAndTranslate: reparseAndTranslateLayout,
		}),
		[
			metrics,
			layoutTranslateJob.items.length,
			layoutTranslateJob.layoutPageCount,
			layoutTranslateJob.partialCompletionFailed,
			partialDialogOpen,
			staleProvider,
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
		layoutTranslatePageStateByPage: metrics.layoutTranslatePageStateByPage,
		layoutTranslateRunning: metrics.layoutTranslateRunning,
		layoutTranslateRetranslating: Boolean(
			metrics.layoutTranslateRunning && layoutTranslateJob.retranslating,
		),
		retranslateWithCurrent: staleProvider
			? retranslateAllLayoutTranslate
			: undefined,
		layoutTranslatePreparing: metrics.layoutTranslatePreparing,
		layoutTranslateWaiting: metrics.layoutTranslateWaiting,
		layoutTranslateQueued,
		layoutTranslateActive: metrics.layoutTranslateActive,
		layoutTranslateLabel,
		layoutTranslatePendingRequired: metrics.layoutTranslatePendingRequired,
		layoutTranslateFromCache: layoutTranslateJob.fromCache,
		layoutTranslateStatus: layoutTranslateJob.status,
		layoutTranslatePartial,
		retryReflow,
		layoutTranslateProgress,
		layoutTranslatePageCounts: metrics.layoutTranslatePageCounts,
		toggleLayoutTranslate,
		ensureLayoutTranslate,
		showLayoutTranslate,
		cancelLayoutTranslate,
		togglePageLayoutTranslate,
		retryPageLayoutTranslate,
	};
}
