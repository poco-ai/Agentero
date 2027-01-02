/**
 * Headless pure-TS controller (`zustand/vanilla`, zero React) for viewer PDF
 * layout translation orchestration.
 *
 * Owns job state, shared JobCenter observer lifecycle, waiting-for-layout
 * queueing, local/page/retry/staged-retranslate execution (via the unified
 * `executeLayoutTranslationRun` engine), comparison adoption, pane restore,
 * and monotonic progress-floor tracking outside React render.
 */

import { createStore } from "zustand/vanilla";
import { errorText } from "@/lib/core/error";
import {
	adjacentContinuationContextRegions,
	countPendingLayoutTranslateItems,
	currentLayoutTranslateCacheKey,
	enqueuePaperLayoutAnalysis,
	flushLayoutTranslateSidecar,
	hasPendingLayoutTranslateItems,
	hydrateLayoutTranslateItems,
	type LayoutTranslateCacheKey,
	type LayoutTranslateItem,
	layoutTranslateSidecarCacheKey,
	listTranslatableLayoutRegions,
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
	EMPTY_LAYOUT_TRANSLATE_JOB,
	type LayoutTranslateJobState,
} from "@/lib/pdf/layout/comparison-translations-store";
import type { LayoutTranslateWriteOptions } from "@/lib/pdf/layout/layout-translate";
import {
	buildAdoptedComparisonJob,
	buildCompactMetadataJobState,
	buildRetrySeedAndJob,
	buildSharedSnapshotJobState,
	cancelPaperLayoutTranslateTasks,
	createTranslatePublishCoalescer,
	type InitialRun,
	type LayoutTranslateWaitTarget,
	layoutTranslateJobPatch,
	layoutTranslateScopeIds,
	mergeTranslatePageItems,
	type RetryRun,
	resetRunningTranslateItems,
	reuseCompletedTranslateItems,
	sameLayoutTranslateCacheIdentity,
	settleRetry,
	tryHydrateCachedDocumentTranslation,
	withPageItems,
} from "@/lib/pdf/layout/translation-coordinator";
import {
	observeDocumentTranslation,
	restoreTranslationPane,
	watchLayoutFailure,
	watchLayoutSidecar,
} from "@/lib/pdf/layout/translation-observer";
import {
	executeLayoutTranslationRun,
	restoreTranslatedLayoutItems,
	snapshotTranslatedLayoutItems,
} from "@/lib/pdf/layout/translation-runner";
import { captureLayoutTarget } from "@/lib/pdf/layout/write-target";
import {
	dismissNotify,
	notifyError,
	notifyWarning,
} from "@/lib/platform/notify";
import { displayTranslateError } from "@/lib/translate";

type LayoutTranslationControllerState = {
	job: LayoutTranslateJobState;
	sourcePreparing: boolean;
	cacheOnly: boolean;
	queued: boolean;
	failure: string | null;
	partialDialogOpen: boolean;
	hiddenPageIndexes: ReadonlySet<number>;
	progressFloor: number;
	adoptedOutput: Uint8Array | null;
};

type LayoutTranslationMessageKey =
	| "pdf.layoutTranslate.needLayout"
	| "pdf.layoutTranslate.reflowFailed"
	| "pdf.layoutTranslate.noText"
	| "pdf.layoutTranslate.parseFailedWhileWaiting";

type LayoutTranslationControllerContext = {
	docId: string;
	layoutRawRegions: PdfLayoutRegion[] | null;
	translationPane: boolean;
	paperAbsPath?: string | null;
	paperRelPath?: string | null;
	paperKey?: string | null;
	vaultPath?: string | null;
	parsePendingForPaper: boolean;
	onRequestLayout?: () => void;
	prepareReflow: (
		items: LayoutTranslateItem[],
		signal?: AbortSignal,
		rawRegions?: PdfLayoutRegion[],
	) => Promise<LayoutTranslateItem[]>;
	cancelReflowBuild: () => void;
	t: (key: LayoutTranslationMessageKey) => string;
	dismissWaitToast?: (toastId: string) => void;
};

type LayoutTranslationControllerDeps = {
	currentCacheKey?: typeof currentLayoutTranslateCacheKey;
	readSidecar?: typeof readLayoutTranslateSidecar;
	runLayoutRegionTranslate?: typeof runLayoutRegionTranslate;
	persistLayoutTranslateSidecarBestEffort?: typeof persistLayoutTranslateSidecarBestEffort;
	flushLayoutTranslateSidecar?: typeof flushLayoutTranslateSidecar;
	captureTarget?: typeof captureLayoutTarget;
};

type WaitingSidecarInputs = Pick<
	LayoutTranslationControllerContext,
	"docId" | "paperAbsPath" | "parsePendingForPaper"
>;

type PaneRestoreInputs = Pick<
	LayoutTranslationControllerContext,
	| "translationPane"
	| "paperAbsPath"
	| "paperRelPath"
	| "vaultPath"
	| "layoutRawRegions"
	| "prepareReflow"
>;

function createInitialState(): LayoutTranslationControllerState {
	return {
		job: EMPTY_LAYOUT_TRANSLATE_JOB,
		sourcePreparing: false,
		cacheOnly: false,
		queued: false,
		failure: null,
		partialDialogOpen: false,
		hiddenPageIndexes: new Set<number>(),
		progressFloor: 0,
		adoptedOutput: null,
	};
}

export function createLayoutTranslationController(
	initialContext: LayoutTranslationControllerContext,
	deps: LayoutTranslationControllerDeps = {},
) {
	const store =
		createStore<LayoutTranslationControllerState>(createInitialState);
	let ctx = initialContext;
	let sharedTranslate: ReturnType<typeof observeDocumentTranslation> | null =
		null;
	let adoptedTranslation: ComparisonTranslation | null = null;
	let completePendingAfterLayout = false;
	let abortController: AbortController | null = null;
	let runEpoch = 0;
	let waitTarget: LayoutTranslateWaitTarget | null = null;

	const getCurrentCacheKey =
		deps.currentCacheKey ?? currentLayoutTranslateCacheKey;
	const readSidecar = deps.readSidecar ?? readLayoutTranslateSidecar;
	const captureTarget = deps.captureTarget ?? captureLayoutTarget;

	const waitToastId = () => `layout-translate-wait:${ctx.docId}`;
	const dismissWaitToast = () => {
		const id = waitToastId();
		if (ctx.dismissWaitToast) ctx.dismissWaitToast(id);
		else dismissNotify(id);
	};

	const canShareDocument = () =>
		Boolean(
			ctx.paperAbsPath &&
				ctx.paperRelPath &&
				ctx.vaultPath &&
				!ctx.vaultPath.startsWith("remote:"),
		);

	const setJob = (
		updater:
			| LayoutTranslateJobState
			| ((prev: LayoutTranslateJobState) => LayoutTranslateJobState),
		extra?: Partial<
			Omit<LayoutTranslationControllerState, "job" | "adoptedOutput">
		>,
	) => {
		store.setState((state) => {
			const nextJob =
				typeof updater === "function" ? updater(state.job) : updater;
			return {
				...extra,
				job: nextJob,
				adoptedOutput:
					adoptedTranslation?.job === nextJob
						? adoptedTranslation.output
						: null,
			};
		});
	};

	const beginRun = () => {
		runEpoch += 1;
		abortController?.abort();
		const ac = new AbortController();
		abortController = ac;
		return ac;
	};

	const revealPage = (pageIndex: number) => {
		store.setState((state) => {
			if (!state.hiddenPageIndexes.has(pageIndex)) return state;
			const next = new Set(state.hiddenPageIndexes);
			next.delete(pageIndex);
			return { hiddenPageIndexes: next };
		});
	};

	const stop = (stopTypeset = false) => {
		runEpoch += 1;
		completePendingAfterLayout = false;
		sharedTranslate?.cancel();
		sharedTranslate = null;
		abortController?.abort();
		abortController = null;
		setJob(
			(prev) => {
				if (prev.status !== "running") return prev;
				if (prev.retranslating) {
					return {
						...prev,
						status: hasPendingLayoutTranslateItems(prev.items)
							? "partial"
							: "done",
						retranslating: false,
						retranslateProgress: null,
						retranslatePages: null,
						partialCompletionFailed: false,
					};
				}
				return {
					...prev,
					status: "cancelled" as const,
					items: resetRunningTranslateItems(prev.items),
					partialCompletionFailed: false,
				};
			},
			{
				queued: false,
				sourcePreparing: false,
				partialDialogOpen: false,
			},
		);
		if (!stopTypeset) return;
		ctx.cancelReflowBuild();
		setJob((prev) =>
			prev.status === "done" || prev.status === "partial"
				? { ...prev, status: "cancelled" }
				: prev,
		);
	};

	const cancelWaitingLayout = () => {
		waitTarget = null;
		completePendingAfterLayout = false;
		dismissWaitToast();
		setJob((prev) => {
			if (prev.status !== "waitingLayout") return prev;
			return { ...prev, status: "idle" as const };
		});
	};

	const cancel = (options?: { stopTypeset?: boolean }) => {
		if (waitTarget) cancelWaitingLayout();
		stop(options?.stopTypeset ?? false);
		cancelPaperLayoutTranslateTasks(ctx.vaultPath, ctx.paperRelPath);
	};

	const enterWaitingLayout = (target: LayoutTranslateWaitTarget) => {
		if (target.mode === "page") completePendingAfterLayout = false;
		waitTarget = target;
		// Remote papers use the source viewer's layout engine. Host jobs require
		// a local vault directory.
		if (ctx.paperAbsPath && !ctx.vaultPath?.startsWith("remote:")) {
			enqueuePaperLayoutAnalysis({
				paperAbsPath: ctx.paperAbsPath,
				focus: true,
				onError: (error) => {
					if (waitTarget !== target) return;
					cancelWaitingLayout();
					notifyError(displayTranslateError(errorText(error)));
				},
			});
		} else if (!ctx.parsePendingForPaper) {
			if (ctx.onRequestLayout) {
				ctx.onRequestLayout();
			} else {
				notifyError(ctx.t("pdf.layoutTranslate.needLayout"));
				return;
			}
		}
		setJob((prev) => ({ ...prev, status: "waitingLayout" as const }));
	};

	const attachSharedTranslate = async (
		mode: "document" | number,
		startRun: boolean,
		ac: AbortController,
		force = false,
		runScopeIds: readonly string[] = [],
		reanalyzeLayout = false,
	): Promise<boolean> => {
		if (
			!ctx.paperAbsPath ||
			!ctx.paperRelPath ||
			!ctx.vaultPath ||
			ctx.vaultPath.startsWith("remote:")
		) {
			return false;
		}
		const observer = observeDocumentTranslation({
			vaultPath: ctx.vaultPath,
			paperRelPath: ctx.paperRelPath,
			paperAbsPath: ctx.paperAbsPath,
			start: startRun,
			force,
			forceLayout: reanalyzeLayout,
			complete: runScopeIds.length > 0,
			signal: ac.signal,
			layoutRawRegions: ctx.layoutRawRegions,
			prepareReflow: (seed, signal) => ctx.prepareReflow(seed, signal),
			onStatus(job) {
				store.setState({
					queued: job.state === "queued",
					failure: job.state === "failed" ? job.error?.trim() || null : null,
				});
			},
			onMetadata(job, meta) {
				setJob((prev) => buildCompactMetadataJobState(prev, job, mode, meta), {
					sourcePreparing:
						!meta?.retranslating &&
						(job.state === "running" || job.state === "queued"),
				});
			},
			onSnapshot(job, snapshot, prepared) {
				setJob(
					(prev) =>
						buildSharedSnapshotJobState(
							prev,
							job,
							snapshot,
							prepared,
							mode,
							runScopeIds,
						),
					{
						sourcePreparing: false,
						queued: job.state === "queued",
						cacheOnly: snapshot.cacheOnly ?? false,
					},
				);
			},
			onError(error) {
				notifyError(ctx.t("pdf.layoutTranslate.reflowFailed"), {
					description: errorText(error),
				});
			},
		});
		sharedTranslate = observer;
		let attached = false;
		try {
			attached = await observer.attached;
			return attached;
		} finally {
			if (!attached && sharedTranslate === observer) sharedTranslate = null;
		}
	};

	const startSharedDocumentTranslate = (
		force = false,
		runScopeIds: readonly string[] = [],
		reanalyzeLayout = false,
		completePending = false,
	) => {
		const ac = beginRun();
		const hasRetained = store
			.getState()
			.job.items.some((item) => Boolean(item.translated?.trim()));
		const stagedRetranslate = force && hasRetained;
		sharedTranslate = null;
		setJob(
			(prev) => ({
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
			}),
			{
				progressFloor: 0,
				hiddenPageIndexes: new Set(),
				partialDialogOpen: false,
				...(stagedRetranslate ? { failure: null } : {}),
				sourcePreparing: !stagedRetranslate,
				queued: false,
			},
		);
		void (async () => {
			if (!force && runScopeIds.length === 0 && !reanalyzeLayout) {
				const cached = await tryHydrateCachedDocumentTranslation({
					vaultPath: ctx.vaultPath,
					docId: ctx.docId,
					paperAbsPath: ctx.paperAbsPath,
					paperRelPath: ctx.paperRelPath,
					layoutRawRegions: ctx.layoutRawRegions,
					cacheKey: getCurrentCacheKey(),
					currentJob: store.getState().job,
					completePending,
					signal: ac.signal,
					prepareReflow: ctx.prepareReflow,
				});
				if (ac.signal.aborted) return;
				if (cached.hit) {
					setJob(cached.painted, {
						cacheOnly: true,
						sourcePreparing: false,
					});
					if (
						!cached.staleProvider &&
						completePending &&
						cached.pendingRequired > 0 &&
						!ac.signal.aborted
					) {
						retryDocument("pending", cached.painted);
					}
					if (abortController === ac) abortController = null;
					return;
				}
			}
			if (ac.signal.aborted) return;
			store.setState({ cacheOnly: false, queued: true });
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
			setJob(
				(prev) =>
					prev.retranslating
						? {
								...prev,
								status: hasPendingLayoutTranslateItems(prev.items)
									? "partial"
									: "done",
								retranslating: false,
								retranslateProgress: null,
								retranslatePages: null,
							}
						: { ...prev, status: "partial" as const },
				{
					sourcePreparing: false,
					queued: false,
				},
			);
			notifyError(displayTranslateError(errorText(error)));
		});
	};

	const prepareLocalRun = async (
		ac: AbortController,
		cacheKey: LayoutTranslateCacheKey,
		seed: LayoutTranslateItem[],
		run: InitialRun,
		contextItems?: readonly LayoutTranslateItem[],
	) => {
		const sidecar = await readSidecar(ctx.paperAbsPath, cacheKey, {
			matchLanguageOnly: true,
		});
		if (ac.signal.aborted) return null;
		const sidecarKey = sidecar?.source
			? layoutTranslateSidecarCacheKey(sidecar)
			: cacheKey;
		const sameProvider = sameLayoutTranslateCacheKey(sidecarKey, cacheKey);
		const prepared = await ctx.prepareReflow(seed, ac.signal);
		if (ac.signal.aborted) return null;
		store.setState({ sourcePreparing: false });
		const hydration = hydrateLayoutTranslateItems(
			reuseCompletedTranslateItems(prepared, sameProvider ? run.previous : []),
			sidecar,
			{ requireReflowSentencePairs: true, contextItems },
		);
		const { items, fromCache, pendingRequired } = hydration;
		if (run.mode === "page") {
			const needsRun = hasPendingLayoutTranslateItems(items);
			const crossProviderPage = fromCache && !sameProvider;
			setJob(
				(prev) => {
					const next = withPageItems(prev, run.pageIndex, items, needsRun);
					return crossProviderPage ? { ...next, cacheKey: sidecarKey } : next;
				},
				{ cacheOnly: !needsRun },
			);
			if (!needsRun) return null;
			return {
				items,
				retainedCacheKey: crossProviderPage ? sidecarKey : cacheKey,
				crossProviderComplete: crossProviderPage,
				previousTranslated: crossProviderPage
					? snapshotTranslatedLayoutItems(items)
					: undefined,
			};
		}
		const painted: LayoutTranslateJobState = {
			...store.getState().job,
			status: !fromCache ? "running" : pendingRequired ? "partial" : "done",
			items,
			cacheKey: fromCache && !sameProvider ? sidecarKey : cacheKey,
			fromCache,
			runScopeIds: items.map((item) => item.id),
		};
		setJob(painted, { cacheOnly: fromCache });
		if (!fromCache) {
			return {
				items,
				retainedCacheKey: cacheKey,
				crossProviderComplete: false,
				previousTranslated: undefined,
			};
		}
		if (sameProvider && run.completePending && pendingRequired > 0) {
			retryDocument("pending", painted);
		}
		return null;
	};

	const runLocalTranslate = async (
		ac: AbortController,
		cacheKey: LayoutTranslateCacheKey,
		seed: LayoutTranslateItem[],
		run: InitialRun | RetryRun,
		contextItems?: readonly LayoutTranslateItem[],
	) => {
		const isCurrent = () => !ac.signal.aborted && abortController === ac;
		const page = run.mode === "page" ? run.pageIndex : null;
		const writeOptions: LayoutTranslateWriteOptions = {
			documentIds: run.mode === "page" ? run.documentIds : undefined,
			signal: ac.signal,
			preserveExisting:
				page !== null ||
				(run.mode === "retry" && Boolean(run.preserveExisting)),
		};
		const stagedRetry = run.mode === "retry" && Boolean(run.staged);
		let attached = false;
		try {
			if (page !== null) {
				attached = await attachSharedTranslate(page, false, ac);
				if (attached || !isCurrent()) return;
			}
			writeOptions.target = await captureTarget(ctx.paperAbsPath);
			if (!isCurrent()) return;

			const prepared =
				run.mode === "retry"
					? {
							items: seed,
							retainedCacheKey: run.retainedCacheKey ?? cacheKey,
							crossProviderComplete: Boolean(run.retainedCacheKey),
							previousTranslated: run.snapshot,
						}
					: await prepareLocalRun(ac, cacheKey, seed, run, contextItems);
			if (!prepared || !isCurrent()) return;

			const runResult = await executeLayoutTranslationRun({
				...prepared,
				retainedItems: stagedRetry ? store.getState().job.items : undefined,
				targetCacheKey: cacheKey,
				stagedRetranslate: stagedRetry,
				restorePreviousOnSettle: run.mode === "retry" && !stagedRetry,
				persistIncremental: run.mode !== "retry",
				paperAbsPath: ctx.paperAbsPath,
				paperKey: ctx.paperKey,
				vaultPath: ctx.vaultPath,
				contextItems,
				writeOptions,
				signal: ac.signal,
				isCurrent,
				createProgressCoalescer: createTranslatePublishCoalescer,
				io: {
					runLayoutRegionTranslate:
						deps.runLayoutRegionTranslate ?? runLayoutRegionTranslate,
					persistLayoutTranslateSidecarBestEffort:
						deps.persistLayoutTranslateSidecarBestEffort ??
						persistLayoutTranslateSidecarBestEffort,
					flushLayoutTranslateSidecar:
						deps.flushLayoutTranslateSidecar ?? flushLayoutTranslateSidecar,
				},
				onProgress: (event) => {
					if (event.kind === "staged") {
						setJob((prev) => ({
							...prev,
							status: prev.retranslating ? "running" : prev.status,
							retranslateProgress: event.retranslateProgress,
							retranslatePages: event.retranslatePages,
						}));
						return;
					}
					setJob((prev) => ({
						...prev,
						status: prev.status === "cancelled" ? "cancelled" : "running",
						items:
							page === null
								? event.items
								: mergeTranslatePageItems(prev.items, page, event.items),
					}));
				},
			});

			if (runResult.aborted || !isCurrent()) return;

			if (stagedRetry) {
				if (runResult.rolledBack) {
					setJob(
						(prev) => ({
							...prev,
							status: hasPendingLayoutTranslateItems(prev.items)
								? "partial"
								: "done",
							retranslating: false,
							retranslateProgress: null,
							retranslatePages: null,
							partialCompletionFailed: true,
						}),
						{ failure: runResult.error ?? null },
					);
					return;
				}
				setJob(
					(prev) => ({
						...prev,
						status: "done",
						items: runResult.items,
						cacheKey: runResult.settledCacheKey,
						retranslating: false,
						retranslateProgress: null,
						retranslatePages: null,
						partialCompletionFailed: false,
					}),
					{ failure: null },
				);
				return;
			}

			setJob((prev) => {
				if (page !== null) {
					const next = withPageItems(prev, page, runResult.items, false);
					return runResult.hasNew
						? { ...next, cacheKey: runResult.settledCacheKey }
						: next;
				}
				if (run.mode === "retry") {
					const next = settleRetry(prev, runResult.items, false);
					return {
						...next,
						cacheKey: runResult.hasNew
							? runResult.settledCacheKey
							: (run.retainedCacheKey ?? next.cacheKey),
					};
				}
				return {
					...prev,
					status: hasPendingLayoutTranslateItems(runResult.items)
						? "partial"
						: "done",
					items: runResult.items,
					partialCompletionFailed: false,
				};
			});
		} catch (error) {
			if (!isCurrent()) return;
			const message = displayTranslateError(errorText(error));
			if (stagedRetry) {
				setJob(
					(prev) => ({
						...prev,
						status: hasPendingLayoutTranslateItems(prev.items)
							? "partial"
							: "done",
						retranslating: false,
						retranslateProgress: null,
						retranslatePages: null,
					}),
					{ failure: message },
				);
				notifyError(message);
				return;
			}
			setJob((prev) => {
				if (run.mode === "document") return { ...prev, status: "partial" };
				const reset = resetRunningTranslateItems(prev.items);
				if (run.mode === "page") {
					return { ...prev, status: "partial", items: reset };
				}
				return settleRetry(
					prev,
					restoreTranslatedLayoutItems(reset, run.snapshot),
					true,
				);
			});
			notifyError(message);
		} finally {
			if (!attached && abortController === ac) {
				if (!ac.signal.aborted) store.setState({ sourcePreparing: false });
				abortController = null;
			}
		}
	};

	const start = ({
		completePending = false,
		pageIndex,
	}: {
		completePending?: boolean;
		pageIndex?: number;
	} = {}) => {
		if (pageIndex === undefined && canShareDocument()) {
			startSharedDocumentTranslate(false, [], false, completePending);
			return;
		}
		const raw = ctx.layoutRawRegions;
		if (!raw?.length) {
			completePendingAfterLayout = completePending;
			enterWaitingLayout(
				pageIndex === undefined
					? { mode: "document" }
					: { mode: "page", pageIndex },
			);
			return;
		}
		completePendingAfterLayout = false;
		const regions = listTranslatableLayoutRegions(raw);
		const selected =
			pageIndex === undefined
				? regions
				: regions.filter((region) => region.pageIndex === pageIndex);
		if (selected.length === 0) {
			if (store.getState().job.status === "waitingLayout") {
				cancelWaitingLayout();
			}
			notifyError(ctx.t("pdf.layoutTranslate.noText"));
			return;
		}
		const ac = beginRun();
		store.setState({ sourcePreparing: true });
		const cacheKey = getCurrentCacheKey();
		const current = store.getState().job;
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
			const job = layoutTranslateJobPatch({
				status: "running",
				items: seed,
				scope: "document",
				reflowPageOnly: false,
				runScopeIds: layoutTranslateScopeIds(seed, true),
				cacheKey,
			});
			setJob(job, {
				hiddenPageIndexes: new Set(),
				progressFloor: 0,
			});
			void runLocalTranslate(ac, cacheKey, seed, {
				mode: "document",
				previous,
				completePending,
			});
			return;
		}

		revealPage(pageIndex);
		setJob((prev) => ({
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
		const contextItems = toLayoutTranslateItems(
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
	};

	const startPage = (pageIndex: number) => start({ pageIndex });

	const togglePage = (pageIndex: number) => {
		const state = store.getState();
		const job = state.job;
		if (job.status === "waitingLayout") return cancelWaitingLayout();
		if (state.hiddenPageIndexes.has(pageIndex)) return revealPage(pageIndex);
		const items = job.items.filter((item) => item.pageIndex === pageIndex);
		const pending = hasPendingLayoutTranslateItems(items);
		const active = job.status === "running" || state.queued;
		const shared = sharedTranslate;
		if (!active && pending) return startPage(pageIndex);

		const protectedRun =
			(job.status === "running" && job.scope === "document") ||
			(Boolean(shared) && active);
		const translated = items.some((item) => item.translated?.trim());
		if (protectedRun && (pending || !translated)) return;
		if (
			!protectedRun &&
			!shared &&
			items.some((item) => item.status === "running")
		) {
			return stop();
		}
		if (!translated) return startPage(pageIndex);
		store.setState((prev) => ({
			hiddenPageIndexes: new Set([...prev.hiddenPageIndexes, pageIndex]),
		}));
	};

	const retryPage = (pageIndex: number) => {
		const state = store.getState();
		const job = state.job;
		if (
			job.status === "running" ||
			job.status === "waitingLayout" ||
			state.queued
		) {
			return;
		}
		const pageItems = job.items.filter((item) => item.pageIndex === pageIndex);
		if (pageItems.some((item) => item.status === "running")) return;
		revealPage(pageIndex);
		startPage(pageIndex);
	};

	const retryDocument = (
		mode: "pending" | "all",
		explicitJob?: LayoutTranslateJobState,
	) => {
		const job = explicitJob ?? store.getState().job;
		if (mode === "all" && canShareDocument()) {
			startSharedDocumentTranslate(true);
			return;
		}
		if (job.status === "running" || job.status === "waitingLayout") return;
		if (mode === "pending" && store.getState().queued) return;
		const targetCacheKey = getCurrentCacheKey();
		if (
			mode === "pending" &&
			job.cacheKey &&
			!sameLayoutTranslateLanguage(job.cacheKey, targetCacheKey)
		) {
			start();
			return;
		}
		const scopeIds = layoutTranslateScopeIds(job.items, mode === "pending");
		if (!scopeIds.length) return;
		if (canShareDocument()) {
			startSharedDocumentTranslate(false, scopeIds);
			return;
		}
		const ac = beginRun();
		const hasRetained = job.items.some((item) =>
			Boolean(item.translated?.trim()),
		);
		if (mode === "all" && hasRetained) {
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
			setJob(running, {
				progressFloor: 0,
				partialDialogOpen: false,
				hiddenPageIndexes: new Set(),
				sourcePreparing: false,
				cacheOnly: false,
				failure: null,
			});
			void runLocalTranslate(ac, targetCacheKey, seed, {
				mode: "retry",
				snapshot: snapshotTranslatedLayoutItems(job.items),
				staged: true,
			});
			return;
		}
		const retainedCacheKey =
			mode === "pending" &&
			hasRetained &&
			job.cacheKey &&
			!sameLayoutTranslateCacheKey(job.cacheKey, targetCacheKey)
				? job.cacheKey
				: undefined;
		const cacheKey =
			mode === "all" || retainedCacheKey
				? targetCacheKey
				: (job.cacheKey ?? targetCacheKey);
		const { seed, running } = buildRetrySeedAndJob(
			job,
			mode,
			retainedCacheKey ?? cacheKey,
			scopeIds,
		);
		setJob(running, {
			progressFloor: 0,
			partialDialogOpen: false,
			hiddenPageIndexes: new Set(),
			sourcePreparing: false,
			cacheOnly: false,
		});
		void runLocalTranslate(ac, cacheKey, seed, {
			mode: "retry",
			snapshot: snapshotTranslatedLayoutItems(job.items),
			preserveExisting: mode === "pending",
			retainedCacheKey,
		});
	};

	const completeMissing = () => retryDocument("pending");
	const retranslateAll = () => retryDocument("all");

	const ensure = (options?: { completePending?: boolean }) => {
		const state = store.getState();
		if (
			state.job.status === "running" ||
			state.job.status === "waitingLayout" ||
			state.queued
		) {
			return;
		}
		start(options);
	};

	const reparseAndTranslate = () => {
		if (canShareDocument()) startSharedDocumentTranslate(false, [], true);
		else notifyError(ctx.t("pdf.layoutTranslate.needLayout"));
	};

	const show = () => {
		store.setState({ hiddenPageIndexes: new Set() });
	};

	const toggle = () => {
		const state = store.getState();
		const job = state.job;
		if (job.status === "waitingLayout") {
			cancelWaitingLayout();
			return;
		}
		if (job.scope === "page") {
			start();
			return;
		}
		if (job.status === "running") {
			stop();
			return;
		}
		if (job.scope !== "document") {
			start();
			return;
		}
		const hasWarning =
			countPendingLayoutTranslateItems(job.items) > 0 &&
			(job.partialCompletionFailed ||
				job.items.some((item) => item.status === "error"));
		if (hasWarning) {
			store.setState({ partialDialogOpen: true });
			return;
		}
		if (state.hiddenPageIndexes.size > 0) {
			store.setState({ hiddenPageIndexes: new Set() });
			return;
		}
		if (job.items.some((item) => item.translated?.trim())) {
			store.setState({
				hiddenPageIndexes: new Set(job.items.map((item) => item.pageIndex)),
			});
			return;
		}
		start();
	};

	const resetForDocument = (docId: string) => {
		if (!docId) return;
		runEpoch += 1;
		abortController?.abort();
		abortController = null;
		waitTarget = null;
		completePendingAfterLayout = false;
		adoptedTranslation = null;
		sharedTranslate = null;
		store.setState(createInitialState());
	};

	const adoptComparison = (source: ComparisonTranslation) => {
		if (!ctx.translationPane) return;
		if (store.getState().job.status !== "idle") return;
		const job = buildAdoptedComparisonJob(source.job);
		adoptedTranslation = { job, output: source.output };
		setJob(job);
	};

	const startWaitingSidecarWatcher = (inputs: WaitingSidecarInputs) => {
		if (
			store.getState().job.status !== "waitingLayout" ||
			!inputs.paperAbsPath
		) {
			return undefined;
		}
		return watchLayoutSidecar(inputs.docId, inputs.paperAbsPath, () => {
			if (!waitTarget || inputs.parsePendingForPaper) return;
			cancelWaitingLayout();
			notifyError(ctx.t("pdf.layoutTranslate.noText"));
		});
	};

	const startWaitingFailureWatcher = () => {
		if (store.getState().job.status !== "waitingLayout") return undefined;
		const fail = () => {
			notifyWarning(ctx.t("pdf.layoutTranslate.parseFailedWhileWaiting"), {
				id: waitToastId(),
			});
			cancelWaitingLayout();
		};
		return watchLayoutFailure(
			ctx.docId,
			ctx.paperAbsPath,
			ctx.paperRelPath,
			ctx.vaultPath,
			fail,
		);
	};

	const checkWaitingAutoStart = () => {
		if (store.getState().job.status !== "waitingLayout") return;
		if (!ctx.layoutRawRegions?.length) return;
		if (!waitTarget) return;
		const target = waitTarget;
		waitTarget = null;
		const completePending = completePendingAfterLayout;
		completePendingAfterLayout = false;
		if (target.mode === "page") startPage(target.pageIndex);
		else start({ completePending });
	};

	const restorePane = (inputs: PaneRestoreInputs) => {
		if (
			!inputs.translationPane ||
			!inputs.paperAbsPath ||
			(inputs.paperRelPath &&
				inputs.vaultPath &&
				!inputs.vaultPath.startsWith("remote:"))
		) {
			return undefined;
		}
		if (abortController || adoptedTranslation?.job === store.getState().job) {
			return undefined;
		}
		const epoch = runEpoch;
		const ac = new AbortController();
		void restoreTranslationPane({
			paperAbsPath: inputs.paperAbsPath,
			layoutRawRegions: inputs.layoutRawRegions,
			prepareReflow: inputs.prepareReflow,
			signal: ac.signal,
			current: () => store.getState().job,
			isStale: () => ac.signal.aborted || epoch !== runEpoch,
			onMiss: () => start(),
			onResult: (patch, ready) => {
				setJob(
					(prev) => ({ ...prev, ...patch }),
					ready ? { cacheOnly: true, sourcePreparing: false } : undefined,
				);
			},
		}).catch((error) => {
			if (!ac.signal.aborted && epoch === runEpoch) {
				notifyError(ctx.t("pdf.layoutTranslate.reflowFailed"), {
					description: errorText(error),
				});
			}
		});
		return () => ac.abort();
	};

	const recordProgressFloor = (progress: number | null) => {
		if (progress == null) return;
		const current = store.getState().progressFloor;
		if (progress > current) {
			store.setState({ progressFloor: progress });
		}
	};

	const dispose = () => {
		runEpoch += 1;
		abortController?.abort();
		abortController = null;
		sharedTranslate = null;
	};

	return {
		store,
		updateContext(nextCtx: LayoutTranslationControllerContext) {
			ctx = nextCtx;
		},
		resetForDocument,
		adoptComparison,
		setPartialDialogOpen(open: boolean) {
			store.setState({ partialDialogOpen: open });
		},
		recordProgressFloor,
		cancel,
		togglePage,
		retryPage,
		completeMissing,
		retranslateAll,
		ensure,
		reparseAndTranslate,
		show,
		toggle,
		startWaitingSidecarWatcher,
		startWaitingFailureWatcher,
		checkWaitingAutoStart,
		restorePane,
		dispose,
	};
}
