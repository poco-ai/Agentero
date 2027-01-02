/**
 * Translation view state adapter for the PDF toolbar and page tags.
 *
 * All orchestration lives in the headless pure-TS controller
 * ({@link createLayoutTranslationController}); this hook only bridges React
 * props, `usePdfReflow`, `comparisonTranslationsStore`, and memoized view
 * metrics.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useStore } from "zustand";
import { useSettings } from "@/hooks/use-app-stores";
import { backgroundTasksStore } from "@/lib/jobs/background-tasks";
import { stripEmbedPdfRevision } from "@/lib/pdf/document-id";
import {
	currentLayoutTranslateCacheKey,
	groupLayoutTranslateItemsByPage,
	type LayoutTranslateItem,
	type LayoutTranslateJobStatus,
	layoutAnalysisStore,
	normalizeLayoutPaperKey,
	type PdfLayoutRegion,
	sameLayoutTranslateCacheKey,
	sameLayoutTranslateLanguage,
} from "@/lib/pdf/layout";
import {
	clearComparisonTranslation,
	comparisonTranslationsStore,
	publishComparisonTranslation,
} from "@/lib/pdf/layout/comparison-translations-store";
import type { LayoutTranslatePageState } from "@/lib/pdf/layout/layout-translate-progress";
import { createLayoutTranslationController } from "@/lib/pdf/layout/translation-controller";
import { deriveLayoutTranslateMetrics } from "@/lib/pdf/layout/translation-coordinator";
import { matchesLayoutTask } from "@/lib/pdf/layout/translation-observer";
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

const NOOP_PREPARE = async (items: LayoutTranslateItem[]) => items;
const NOOP_CANCEL = () => {};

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
	const comparisonSource = useStore(comparisonTranslationsStore, (sources) =>
		translationSourceId ? sources[translationSourceId] : undefined,
	);
	const comparisonViewId = stripEmbedPdfRevision(docId);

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

	const context = {
		docId,
		layoutRawRegions,
		translationPane,
		paperAbsPath,
		paperRelPath,
		paperKey,
		vaultPath,
		parsePendingForPaper,
		onRequestLayout,
		t,
		dismissWaitToast: (toastId: string) => toast.dismiss(toastId),
	};
	const [controller] = useState(() =>
		createLayoutTranslationController({
			...context,
			prepareReflow: NOOP_PREPARE,
			cancelReflowBuild: NOOP_CANCEL,
		}),
	);
	const state = useStore(controller.store);
	const { job: layoutTranslateJob } = state;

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

	useLayoutEffect(() => {
		controller.updateContext({ ...context, prepareReflow, cancelReflowBuild });
	});

	// Abort active runs when switching documents or unmounting.
	const lastDocIdRef = useRef(docId);
	useEffect(() => {
		if (!docId) return;
		if (lastDocIdRef.current !== docId) {
			lastDocIdRef.current = docId;
			controller.resetForDocument(docId);
		}
		return () => {
			controller.dispose();
		};
	}, [controller, docId]);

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
		controller.adoptComparison(comparisonSource);
	}, [controller, translationPane, comparisonSource]);

	useEffect(() => {
		if (layoutTranslateJob.status !== "waitingLayout" || !paperAbsPath) return;
		// An empty sidecar can land before the parse job completes. Recheck it
		// when the job settles, even if no further write is emitted.
		return controller.startWaitingSidecarWatcher({
			docId,
			paperAbsPath,
			parsePendingForPaper,
		});
	}, [
		controller,
		layoutTranslateJob.status,
		docId,
		paperAbsPath,
		parsePendingForPaper,
	]);

	useEffect(() => {
		if (layoutTranslateJob.status !== "waitingLayout") return;
		if (!layoutRawRegions?.length) return;
		controller.checkWaitingAutoStart();
	}, [controller, layoutTranslateJob.status, layoutRawRegions]);

	useEffect(() => {
		if (layoutTranslateJob.status !== "waitingLayout") return;
		return controller.startWaitingFailureWatcher();
	}, [controller, layoutTranslateJob.status]);

	useEffect(() => {
		if (!translationPane || !paperAbsPath) return;
		// The source pane can publish or replace its layout after cache hydration.
		return controller.restorePane({
			translationPane,
			paperAbsPath,
			paperRelPath,
			vaultPath,
			layoutRawRegions,
			prepareReflow,
		});
	}, [
		controller,
		translationPane,
		paperAbsPath,
		paperRelPath,
		vaultPath,
		layoutRawRegions,
		prepareReflow,
	]);

	const layoutTranslateByPageRef = useRef<
		ReadonlyMap<number, readonly LayoutTranslateItem[]>
	>(new Map());
	const layoutTranslateItemsByPage = useMemo(() => {
		const grouped = groupLayoutTranslateItemsByPage(
			state.hiddenPageIndexes.size > 0
				? reflowItems.filter(
						(item) => !state.hiddenPageIndexes.has(item.pageIndex),
					)
				: reflowItems,
			layoutTranslateByPageRef.current,
		);
		layoutTranslateByPageRef.current = grouped;
		return grouped;
	}, [reflowItems, state.hiddenPageIndexes]);

	const metrics = useMemo(
		() =>
			deriveLayoutTranslateMetrics({
				job: layoutTranslateJob,
				reflowItems,
				hiddenPageIndexes: state.hiddenPageIndexes,
				deferPdf,
				reflowReady,
				reflowFinalFailed,
				reflowPages,
				sourcePreparing: state.sourcePreparing,
				cacheOnly: state.cacheOnly,
				layoutTranslateQueued: state.queued,
				layoutTranslateFailure: state.failure,
			}),
		[
			layoutTranslateJob,
			reflowItems,
			state.hiddenPageIndexes,
			deferPdf,
			reflowReady,
			reflowFinalFailed,
			reflowPages,
			state.sourcePreparing,
			state.cacheOnly,
			state.queued,
			state.failure,
		],
	);

	const layoutTranslateProgress =
		metrics.rawTranslateProgress == null
			? null
			: Math.max(state.progressFloor, metrics.rawTranslateProgress);
	useEffect(() => {
		controller.recordProgressFloor(layoutTranslateProgress);
	}, [controller, layoutTranslateProgress]);

	const layoutTranslateLabel = t(metrics.layoutTranslateLabelKey);
	const hasTranslatedText = layoutTranslateJob.items.some((item) =>
		Boolean(item.translated?.trim()),
	);
	const staleProvider = Boolean(
		layoutTranslateJob.scope === "document" &&
			!metrics.layoutTranslateRunning &&
			!metrics.layoutTranslateWaiting &&
			!state.queued &&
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
			open: state.partialDialogOpen,
			completionFailed: layoutTranslateJob.partialCompletionFailed,
			failureMessage: metrics.layoutTranslateFailureDetail,
			layoutWarningPages: metrics.layoutWarningPages || null,
			layoutWarningCount: metrics.layoutWarningPageCount,
			layoutPageCount: layoutTranslateJob.layoutPageCount,
			translatedPageCount: metrics.translatedPageCount,
			onOpenChange: controller.setPartialDialogOpen,
			staleProvider,
			onCompleteMissing: controller.completeMissing,
			onRetranslateAll: controller.retranslateAll,
			onReparseAndTranslate: controller.reparseAndTranslate,
		}),
		[
			metrics,
			layoutTranslateJob.items.length,
			layoutTranslateJob.layoutPageCount,
			layoutTranslateJob.partialCompletionFailed,
			state.partialDialogOpen,
			staleProvider,
			controller,
		],
	);

	return {
		reflowBusy,
		reflowReady,
		reflowOutput: reflowOutput ?? state.adoptedOutput,
		exportTranslatedPdf,
		layoutTranslateItemsByPage,
		layoutTranslatePageStateByPage: metrics.layoutTranslatePageStateByPage,
		layoutTranslateRunning: metrics.layoutTranslateRunning,
		layoutTranslateRetranslating: Boolean(
			metrics.layoutTranslateRunning && layoutTranslateJob.retranslating,
		),
		retranslateWithCurrent: staleProvider
			? controller.retranslateAll
			: undefined,
		layoutTranslatePreparing: metrics.layoutTranslatePreparing,
		layoutTranslateWaiting: metrics.layoutTranslateWaiting,
		layoutTranslateQueued: state.queued,
		layoutTranslateActive: metrics.layoutTranslateActive,
		layoutTranslateLabel,
		layoutTranslatePendingRequired: metrics.layoutTranslatePendingRequired,
		layoutTranslateFromCache: layoutTranslateJob.fromCache,
		layoutTranslateStatus: layoutTranslateJob.status,
		layoutTranslatePartial,
		retryReflow,
		layoutTranslateProgress,
		layoutTranslatePageCounts: metrics.layoutTranslatePageCounts,
		toggleLayoutTranslate: controller.toggle,
		ensureLayoutTranslate: controller.ensure,
		showLayoutTranslate: controller.show,
		cancelLayoutTranslate: controller.cancel,
		togglePageLayoutTranslate: controller.togglePage,
		retryPageLayoutTranslate: controller.retryPage,
	};
}
