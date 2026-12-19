/**
 * Translation view state for the PDF toolbar and page tags. Paper-wide work is
 * owned by JobCenter; viewers subscribe without owning its lifetime. Loose PDF
 * and standalone page runs use a local abort controller.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useStore } from "zustand";
import type { JobSnapshot } from "@/generated/bindings";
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
	groupLayoutTranslateItemsByPage,
	hasPendingLayoutTranslateItems,
	hydrateLayoutTranslateItems,
	type LayoutTranslateCacheKey,
	type LayoutTranslateItem,
	type LayoutTranslateJobStatus,
	layoutAnalysisStore,
	layoutSentenceScope,
	layoutSidecarBlocksAnalysis,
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
	type ComparisonTranslation,
	clearComparisonTranslation,
	comparisonTranslationsStore,
	EMPTY_LAYOUT_TRANSLATE_JOB,
	type LayoutTranslateJobState,
	publishComparisonTranslation,
} from "@/lib/pdf/layout/comparison-translations-store";
import {
	layoutSidecarNeedsTextLayer,
	subscribeLayoutSidecarWrite,
} from "@/lib/pdf/layout/io";
import type { LayoutTranslateWriteOptions } from "@/lib/pdf/layout/layout-translate";
import type { LayoutTranslatePageState } from "@/lib/pdf/layout/layout-translate-progress";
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
	readCompactTranslationWireMeta,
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
	isInsidePreservedRegion,
	preservedLayoutRegions,
} from "@/lib/pdf/layout/translation-exclusions";
import {
	observePaperTranslation,
	type TranslationSnapshot,
	type TranslationWireMeta,
} from "@/lib/pdf/layout/translation-job";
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
	const [sourcePreparing, setSourcePreparing] = useState(false);
	const [cacheOnly, setCacheOnly] = useState(false);
	const [layoutTranslateQueued, setLayoutTranslateQueued] = useState(false);
	const sharedTranslateRef = useRef<{
		jobId: string | null;
		cancelRequested: boolean;
	} | null>(null);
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
							setLayoutTranslateJob((prev) =>
								buildCompactMetadataJobState(prev, job, mode),
							);
							if (job.state === "failed" || job.state === "skipped") {
								setSourcePreparing(false);
							}
							return;
						}
						latest = { job, snapshot };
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
					const next = { ...prev, status: "partial" as const };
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
		) => {
			const sidecar = await readLayoutTranslateSidecar(paperAbsPath, cacheKey);
			if (ac.signal.aborted) return null;
			const prepared = await prepareReflow(seed, ac.signal);
			if (ac.signal.aborted) return null;
			setSourcePreparing(false);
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
			const cacheKey = job.cacheKey ?? currentLayoutTranslateCacheKey();
			const { seed, running } = buildRetrySeedAndJob(
				job,
				mode,
				cacheKey,
				scopeIds,
			);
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
		if (translationPane || !paperAbsPath) return;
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
		let cancelled = false;
		let ticket = 0;
		const load = async () => {
			const currentTicket = ++ticket;
			const cached = await readLayoutSidecar(paperAbsPath);
			if (cancelled || currentTicket !== ticket || !cached) return;
			if (layoutSidecarNeedsTextLayer(cached)) return;
			if (cached.regions.length === 0) {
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
				if (!savedLayout?.regions.length) return;
				raw = savedLayout.regions;
			}
			const preserved = preservedLayoutRegions(raw);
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
				startLayoutTranslateRef.current();
				return;
			}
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
