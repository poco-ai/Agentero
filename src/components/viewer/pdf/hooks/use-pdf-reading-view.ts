/**
 * Reading-view mode orchestration (原文 / 译文 / 对照 / 双语) for `PdfViewerInner`.
 *
 * Split into two hooks so `usePdfReadingViewState` can initialize before
 * `usePdfNavigation` and `usePdfLayoutCluster`, while `usePdfReadingViewSync`
 * wires view-mode switching, restore auto-attach, and translation-pane sync
 * after the layout/translation cluster is mounted.
 */

import type { DocumentManagerCapability } from "@embedpdf/plugin-document-manager";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ReaderHandle } from "@/components/viewer/pdf/reader/bilingual-reader";
import {
	usePdfDocumentSurface,
	usePdfTranslationPaneOpen,
} from "@/hooks/use-pdf-document-surface";
import type { LayoutTranslateItem, PdfLayoutRegion } from "@/lib/pdf/layout";
import type { PdfNavigationTarget } from "@/lib/pdf/pending-pdf-page";
import {
	type PdfViewMode,
	readPdfViewMode,
	writePdfViewMode,
} from "@/lib/pdf/view-mode";
import { notifyError } from "@/lib/platform/notify";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";

export type PdfReadingViewState = ReturnType<typeof usePdfReadingViewState>;

export function usePdfReadingViewState({
	docId,
	baseDocId,
	paperAbsPath,
	paperKey,
	pdfPage,
	translationPane,
	translationOnly,
	plainViewer,
	isRemotePaper,
	docCap,
}: {
	docId: string;
	baseDocId: string;
	paperAbsPath: string | null;
	paperKey: string | null;
	pdfPage: number;
	translationPane: boolean;
	translationOnly: boolean;
	plainViewer: boolean;
	isRemotePaper: boolean;
	docCap: DocumentManagerCapability | null;
}) {
	const [singleViewMode, setSingleViewMode] = useState<
		Exclude<PdfViewMode, "dual">
	>(() => readPdfViewMode(paperKey));
	const translationEnsureAtRef = useRef(0);
	const restoredEnsureDoneRef = useRef(false);
	/** 对照 → 译文 closes the pane but keeps the running translation. */
	const paneCloseKeepsJobRef = useRef(false);
	const paneWasOpenRef = useRef(false);
	const documentSurface = usePdfDocumentSurface(baseDocId);
	const translationPaneOpen = usePdfTranslationPaneOpen(
		baseDocId,
		paperAbsPath ?? paperKey,
	);
	const viewMode: PdfViewMode = translationPaneOpen ? "dual" : singleViewMode;
	const readerEnabled =
		viewMode === "bilingual" &&
		!translationPane &&
		!translationOnly &&
		!plainViewer &&
		!isRemotePaper;
	const readerDocument = readerEnabled ? docCap?.getDocument(docId) : undefined;
	const showTranslatedPages =
		translationPane || (!readerEnabled && viewMode === "translated");
	const readerRef = useRef<ReaderHandle | null>(null);
	const readerPosition = useRef<PdfNavigationTarget | null>(null);
	const [readerPage, setReaderPage] = useState<number | null>(null);
	const [readerScale, setReaderScale] = useState(1);
	const currentPage = readerEnabled ? (readerPage ?? pdfPage) : pdfPage;
	const [matches, setMatches] = useState({ total: 0, index: -1 });

	// 对照 is a comparison view: the left pane is the original, not 译文. Keep the
	// stored single-pane view at 原文 while the pane is open so closing the pane
	// (tab ×, ⇧⌘T cleanup, etc.) lands back on 原文 rather than a stale 译文.
	useEffect(() => {
		if (!translationPaneOpen) return;
		if (singleViewMode === "original") return;
		setSingleViewMode("original");
		writePdfViewMode(paperKey, "original");
	}, [translationPaneOpen, singleViewMode, paperKey]);

	// Re-seed the persisted view and the ensure guards when this mounted viewer
	// is reused for another paper, and re-arm the one-shot restore when the PDF
	// is reloaded in place (same paper, new docId / wiped translation job).
	const viewModePaperRef = useRef<string | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: docId is not read here; it re-arms the guards when the same PDF reloads in place.
	useEffect(() => {
		if (viewModePaperRef.current !== paperKey) {
			viewModePaperRef.current = paperKey;
			setSingleViewMode(readPdfViewMode(paperKey));
		}
		translationEnsureAtRef.current = 0;
		restoredEnsureDoneRef.current = false;
	}, [paperKey, docId]);

	return {
		singleViewMode,
		setSingleViewMode,
		translationEnsureAtRef,
		restoredEnsureDoneRef,
		paneCloseKeepsJobRef,
		paneWasOpenRef,
		documentSurface,
		translationPaneOpen,
		viewMode,
		readerEnabled,
		readerDocument,
		showTranslatedPages,
		readerRef,
		readerPosition,
		readerPage,
		setReaderPage,
		readerScale,
		setReaderScale,
		currentPage,
		matches,
		setMatches,
	};
}

export function usePdfReadingViewSync({
	state,
	baseDocId,
	paperAbsPath,
	paperKey,
	isActive,
	translationPane,
	translationOnly,
	plainViewer,
	isRemotePaper,
	goToPage,
	goToRegion,
	layoutRawRegions,
	requestLayout,
	layoutTranslateItemsByPage,
	layoutTranslateRunning,
	layoutTranslatePreparing,
	layoutTranslateWaiting,
	layoutTranslateQueued,
	layoutTranslateActive,
	toggleLayoutTranslate,
	ensureLayoutTranslate,
	showLayoutTranslate,
	cancelLayoutTranslate,
	togglePageLayoutTranslate,
}: {
	state: PdfReadingViewState;
	baseDocId: string;
	paperAbsPath: string | null;
	paperKey: string | null;
	isActive: boolean;
	translationPane: boolean;
	translationOnly: boolean;
	plainViewer: boolean;
	isRemotePaper: boolean;
	goToPage: (page: number) => void;
	goToRegion: (region: NonNullable<PdfNavigationTarget["region"]>) => void;
	layoutRawRegions: PdfLayoutRegion[] | null;
	requestLayout: () => void;
	layoutTranslateItemsByPage: ReadonlyMap<
		number,
		readonly LayoutTranslateItem[]
	>;
	layoutTranslateRunning: boolean;
	layoutTranslatePreparing: boolean;
	layoutTranslateWaiting: boolean;
	layoutTranslateQueued: boolean;
	layoutTranslateActive: boolean;
	toggleLayoutTranslate: () => void;
	ensureLayoutTranslate: (options?: { completePending?: boolean }) => void;
	showLayoutTranslate: () => void;
	cancelLayoutTranslate: (options?: { stopTypeset?: boolean }) => void;
	togglePageLayoutTranslate: (pageIndex: number) => void;
}) {
	const { t } = useTranslation("viewer");
	const {
		setSingleViewMode,
		translationEnsureAtRef,
		restoredEnsureDoneRef,
		paneCloseKeepsJobRef,
		paneWasOpenRef,
		documentSurface,
		translationPaneOpen,
		viewMode,
		readerEnabled,
		readerPosition,
		setReaderPage,
	} = state;

	// Return to the source block after the PDF layers are visible again.
	useEffect(() => {
		if (readerEnabled) return;
		const target = readerPosition.current;
		if (!target) return;
		readerPosition.current = null;
		setReaderPage(null);
		if (target.region) goToRegion(target.region);
		else goToPage(target.page);
	}, [readerEnabled, readerPosition, setReaderPage, goToRegion, goToPage]);

	const stopLayoutTranslateWithTypeset = useCallback(() => {
		cancelLayoutTranslate({ stopTypeset: true });
	}, [cancelLayoutTranslate]);

	const hasAnyTranslation = useMemo(
		() =>
			[...layoutTranslateItemsByPage.values()].some((items) =>
				items.some((item) => Boolean(item.translated?.trim())),
			),
		[layoutTranslateItemsByPage],
	);
	const ensureLayoutTranslateRef = useRef(ensureLayoutTranslate);
	ensureLayoutTranslateRef.current = ensureLayoutTranslate;

	const ensureTranslationForReading = useCallback(
		(options?: { completePending?: boolean }) => {
			if (
				layoutTranslateRunning ||
				layoutTranslateWaiting ||
				layoutTranslatePreparing ||
				layoutTranslateQueued
			) {
				return;
			}
			if (options?.completePending) {
				ensureLayoutTranslateRef.current({ completePending: true });
				return;
			}
			if (hasAnyTranslation) return;
			const now = Date.now();
			if (now - translationEnsureAtRef.current < 1000) return;
			translationEnsureAtRef.current = now;
			ensureLayoutTranslateRef.current();
		},
		[
			hasAnyTranslation,
			layoutTranslateRunning,
			layoutTranslateWaiting,
			layoutTranslatePreparing,
			layoutTranslateQueued,
			translationEnsureAtRef,
		],
	);

	const handleSelectViewMode = useCallback(
		(next: PdfViewMode) => {
			if (translationOnly || plainViewer || isRemotePaper) return;
			if (next === "dual") {
				if (!documentSurface) return;
				if (!translationPaneOpen) {
					if (!paperAbsPath) {
						notifyError(t("pdf.viewMode.paneUnavailable"));
						return;
					}
					setSingleViewMode("original");
					writePdfViewMode(paperKey, "original");
					documentSurface.openTranslation(baseDocId, paperAbsPath);
				}
				// Remote panes cannot share a host job. Only the companion translates;
				// the source viewer supplies any missing layout.
				if (isRemoteVaultHandle(paperAbsPath)) {
					if (!layoutRawRegions?.length && !layoutTranslateWaiting)
						requestLayout();
				} else {
					ensureTranslationForReading();
				}
				return;
			}
			if (next === "original") {
				paneCloseKeepsJobRef.current = false;
				if (translationPaneOpen) documentSurface?.closeTranslation(baseDocId);
				setSingleViewMode("original");
				writePdfViewMode(paperKey, "original");
				cancelLayoutTranslate();
				return;
			}
			if (translationPaneOpen) {
				paneCloseKeepsJobRef.current = true;
				documentSurface?.closeTranslation(baseDocId);
			}
			setSingleViewMode(next);
			writePdfViewMode(paperKey, next);
			showLayoutTranslate();
			ensureTranslationForReading({ completePending: true });
		},
		[
			translationOnly,
			plainViewer,
			isRemotePaper,
			translationPaneOpen,
			documentSurface,
			paperAbsPath,
			layoutRawRegions,
			layoutTranslateWaiting,
			requestLayout,
			baseDocId,
			paperKey,
			setSingleViewMode,
			paneCloseKeepsJobRef,
			showLayoutTranslate,
			cancelLayoutTranslate,
			ensureTranslationForReading,
			t,
		],
	);

	const showReaderOriginal = useCallback(
		(target: PdfNavigationTarget) => {
			readerPosition.current = target;
			handleSelectViewMode("original");
		},
		[readerPosition, handleSelectViewMode],
	);

	// Closing the 对照 pane by hand returns the reader to 原文 and cancels the job.
	useEffect(() => {
		const wasOpen = paneWasOpenRef.current;
		paneWasOpenRef.current = translationPaneOpen;
		if (!documentSurface || !wasOpen || translationPaneOpen) return;
		const keepJob = paneCloseKeepsJobRef.current;
		paneCloseKeepsJobRef.current = false;
		if (keepJob) return;
		setSingleViewMode("original");
		writePdfViewMode(paperKey, "original");
		cancelLayoutTranslate();
	}, [
		translationPaneOpen,
		documentSurface,
		paperKey,
		paneWasOpenRef,
		paneCloseKeepsJobRef,
		setSingleViewMode,
		cancelLayoutTranslate,
	]);

	// ⌥A toggles the reading view: 原文 ↔ 译文 (leaving 对照 closes its pane).
	const handleToggleTranslationView = useCallback(() => {
		handleSelectViewMode(viewMode === "original" ? "translated" : "original");
	}, [handleSelectViewMode, viewMode]);

	// A paper reopened in 译文/双语 auto-attaches to the cache-first job once.
	useEffect(() => {
		if (restoredEnsureDoneRef.current) return;
		if (translationPane || translationOnly || plainViewer || isRemotePaper)
			return;
		if (!documentSurface || !isActive) return;
		if (viewMode !== "translated" && viewMode !== "bilingual") return;
		restoredEnsureDoneRef.current = true;
		ensureTranslationForReading();
	}, [
		restoredEnsureDoneRef,
		translationPane,
		translationOnly,
		plainViewer,
		isRemotePaper,
		documentSurface,
		isActive,
		viewMode,
		ensureTranslationForReading,
	]);

	// Translation pane: wait for the sidecar hydrate before auto-starting.
	const translationAutoStartedRef = useRef(false);
	const hadLayoutRegionsRef = useRef(false);
	const layoutTranslateActiveRef = useRef(layoutTranslateActive);
	layoutTranslateActiveRef.current = layoutTranslateActive;
	const layoutTranslateRunningRef = useRef(layoutTranslateRunning);
	layoutTranslateRunningRef.current = layoutTranslateRunning;
	useEffect(() => {
		if (!translationPane) return;
		const hasRegions = (layoutRawRegions?.length ?? 0) > 0;
		if (hasRegions) {
			hadLayoutRegionsRef.current = true;
		} else if (hadLayoutRegionsRef.current) {
			translationAutoStartedRef.current = false;
			hadLayoutRegionsRef.current = false;
		}
		if (!hasRegions) return;
		if (translationAutoStartedRef.current) return;
		if (layoutTranslateActive || layoutTranslateRunning) {
			translationAutoStartedRef.current = true;
			return;
		}
		const timer = window.setTimeout(() => {
			if (translationAutoStartedRef.current) return;
			if (
				layoutTranslateActiveRef.current ||
				layoutTranslateRunningRef.current
			) {
				translationAutoStartedRef.current = true;
				return;
			}
			translationAutoStartedRef.current = true;
			toggleLayoutTranslate();
		}, 250);
		return () => window.clearTimeout(timer);
	}, [
		translationPane,
		layoutRawRegions,
		layoutTranslateActive,
		layoutTranslateRunning,
		toggleLayoutTranslate,
	]);

	const handleTogglePageTranslate = useCallback(
		(pageIndex: number) => {
			if (viewMode === "dual" || viewMode === "bilingual") return;
			if (viewMode === "original") {
				setSingleViewMode("translated");
				writePdfViewMode(paperKey, "translated");
				showLayoutTranslate();
				const pageHasTranslation = (
					layoutTranslateItemsByPage.get(pageIndex) ?? []
				).some((item) => Boolean(item.translated?.trim()));
				if (pageHasTranslation) {
					ensureTranslationForReading({ completePending: true });
					return;
				}
			}
			togglePageLayoutTranslate(pageIndex);
		},
		[
			viewMode,
			paperKey,
			setSingleViewMode,
			showLayoutTranslate,
			layoutTranslateItemsByPage,
			ensureTranslationForReading,
			togglePageLayoutTranslate,
		],
	);

	return {
		stopLayoutTranslateWithTypeset,
		handleSelectViewMode,
		showReaderOriginal,
		handleToggleTranslationView,
		handleTogglePageTranslate,
	};
}
