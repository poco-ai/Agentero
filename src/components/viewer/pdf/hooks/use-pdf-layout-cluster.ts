/**
 * Layout-analysis cluster for the PDF viewer: region buckets, the analysis
 * run, the Figures-panel handlers and the
 * bulk-translate job.
 *
 * Grouped because they form one capability around `layoutAnalysisStore` +
 * the layout-analysis plugin: the run feeds the store, the store feeds the
 * buckets / Figures rail, and bulk translate walks the run's raw regions.
 * Capability scopes (scroll / layout / doc manager) are passed in as refs —
 * EmbedPDF returns a fresh scope object every render, so they must never
 * become effect deps inside this cluster.
 */

import type { PdfEngine } from "@embedpdf/models";
import type { useDocumentManagerCapability } from "@embedpdf/plugin-document-manager/react";
import type { useLayoutAnalysisCapability } from "@embedpdf/plugin-layout-analysis/react";
import type { useScroll } from "@embedpdf/plugin-scroll/react";
import {
	type RefObject,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { EMPTY_LAYOUT_REGIONS_BY_PAGE } from "@/components/viewer/pdf/constants";
import type { PdfLayoutRegions } from "@/components/viewer/pdf/hooks/use-pdf-layout-regions";
import { usePdfLayoutRegions } from "@/components/viewer/pdf/hooks/use-pdf-layout-regions";
import { usePdfLayoutRun } from "@/components/viewer/pdf/hooks/use-pdf-layout-run";
import { usePdfLayoutTranslate } from "@/components/viewer/pdf/hooks/use-pdf-layout-translate";
import { renderPdfRegionPromptImage } from "@/components/viewer/pdf/region-crop";
import { commands } from "@/generated/bindings";
import type { PromptImage } from "@/lib/agent/api";
import {
	hoverableLayoutRegionsByPage,
	type LayoutIndexSidecar,
	type PdfLayoutRegion,
	readLayoutIndex,
	setFocusedLayoutRegion,
} from "@/lib/pdf/layout";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";

type LayoutCapability = ReturnType<
	typeof useLayoutAnalysisCapability
>["provides"];

type DocumentManagerCapability = ReturnType<
	typeof useDocumentManagerCapability
>["provides"];

type ScrollCapability = ReturnType<typeof useScroll>["provides"];

export type UsePdfLayoutClusterOptions = {
	docId: string;
	translationPane?: boolean;
	deferPdf?: boolean;
	totalPages: number;
	/** Workspace active tab; only the active viewer auto-runs the analysis. */
	isActive: boolean;
	/** Paper folder holding the `layout.json` sidecar (null for loose PDFs). */
	paperAbsPath: string | null;
	/** Vault-relative path, used as the background-task label. */
	paperRelPath: string | null;
	/** Stable paper identifier for per-document Agent session reuse. */
	paperKey: string | null;
	/** Vault root passed to the Agent as its cwd. */
	vaultPath: string | null;
	/** Viewer PDF bytes; hashed into the reflow IR cache key. */
	pdfBytes?: ArrayBuffer | null;
	/** Layout capability value gates the auto-run effect; the ref is never a dep. */
	layoutCap: LayoutCapability;
	layoutCapRef: RefObject<LayoutCapability>;
	/** Document manager scope + ref (fresh scope each render, never a dep). */
	docCap: DocumentManagerCapability;
	docCapRef: RefObject<DocumentManagerCapability>;
	/** Shared PDFium engine mirror, for region-crop thumbnails. */
	engineRef: RefObject<PdfEngine | null>;
	/** Scroll scope mirror, for region jumps. */
	scrollRef: RefObject<ScrollCapability>;
	/** True for remote papers with no local sidecar; disables layout analysis. */
	isRemotePaper?: boolean;
	/** True for PDFs outside papers/ (plain viewer): no layout analysis. */
	plainViewer?: boolean;
};

export type PdfLayoutCluster = PdfLayoutRegions &
	ReturnType<typeof usePdfLayoutRun> &
	ReturnType<typeof usePdfLayoutTranslate> & {
		/** Figures panel: run (or re-run) the layout analysis. */
		handleAnalyzeLayout: () => void;
		/** Figures panel: scroll to a region and focus-outline it. */
		handleJumpToLayoutRegion: (region: PdfLayoutRegion) => void;
		/** Figures panel thumbnails: render a region crop (null on any miss). */
		handleRenderLayoutThumb: (
			region: PdfLayoutRegion,
		) => Promise<PromptImage | null>;
		/** Loaded `source/layout-index.json` sidecar (null when unavailable). */
		layoutIndex: LayoutIndexSidecar | null;
		/** Sidebar visual regions (figures, tables, algorithms, numbered formulas) by page. */
		figureCopyRegionsByPage: ReadonlyMap<number, PdfLayoutRegion[]>;
		/** Best-effort backfill of derived layout PNG crops on disk. */
		handleEnsureLayoutImages: () => void;
	};

export function usePdfLayoutCluster({
	docId,
	translationPane = false,
	deferPdf,
	totalPages,
	isActive,
	paperAbsPath,
	paperRelPath,
	paperKey,
	vaultPath,
	pdfBytes,
	layoutCap,
	layoutCapRef,
	docCap,
	docCapRef,
	engineRef,
	scrollRef,
	isRemotePaper = false,
	plainViewer = false,
}: UsePdfLayoutClusterOptions): PdfLayoutCluster {
	// Four hooks: region buckets, the analysis run, hover (sole owner of the two
	// mutually exclusive hover cards) and the bulk-translate job.
	const {
		layoutOverlayVisible,
		layoutDocRegions,
		layoutRawRegions,
		selectableRegionsByPage,
		rawRegionsByPage,
	} = usePdfLayoutRegions(docId);

	const figureCopyRegionsByPage = useMemo(
		() =>
			layoutDocRegions && !plainViewer && !isRemotePaper
				? hoverableLayoutRegionsByPage(layoutDocRegions)
				: EMPTY_LAYOUT_REGIONS_BY_PAGE,
		[layoutDocRegions, plainViewer, isRemotePaper],
	);

	const [layoutIndex, setLayoutIndex] = useState<LayoutIndexSidecar | null>(
		null,
	);
	const ensuringImagesRef = useRef(false);

	useEffect(() => {
		if (!paperAbsPath || plainViewer || isRemotePaper || !layoutDocRegions) {
			setLayoutIndex(null);
			return;
		}
		let cancelled = false;
		void readLayoutIndex(paperAbsPath).then((next) => {
			if (!cancelled) setLayoutIndex(next);
		});
		return () => {
			cancelled = true;
		};
	}, [paperAbsPath, plainViewer, isRemotePaper, layoutDocRegions]);

	const handleEnsureLayoutImages = useCallback(() => {
		if (
			!isTauri() ||
			!paperAbsPath ||
			plainViewer ||
			isRemotePaper ||
			paperAbsPath.startsWith("remote:") ||
			ensuringImagesRef.current
		) {
			return;
		}
		ensuringImagesRef.current = true;
		void callCommand(() => commands.layoutEnsureImages(paperAbsPath, null))
			.then(() => readLayoutIndex(paperAbsPath))
			.then((next) => {
				if (next) setLayoutIndex(next);
			})
			.catch(() => {})
			.finally(() => {
				ensuringImagesRef.current = false;
			});
	}, [paperAbsPath, plainViewer, isRemotePaper]);

	const { startLayoutAnalysisRef, layoutTaskRef } = usePdfLayoutRun({
		docId,
		paperAbsPath,
		paperRelPath,
		isActive,
		totalPages,
		layoutCap,
		layoutCapRef,
		docCap,
		docCapRef,
		isRemotePaper,
		plainViewer,
		translationPane,
	});

	const handleAnalyzeLayout = useCallback(() => {
		if (isRemotePaper || plainViewer) return;
		startLayoutAnalysisRef.current({
			force: false,
			showOverlay: true,
			asBackgroundTask: true,
			notifyOnError: true,
		});
	}, [isRemotePaper, plainViewer, startLayoutAnalysisRef]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: scrollRef is an injected stable ref; EmbedPDF returns a fresh scope object per render, so only the ref may be read here.
	const handleJumpToLayoutRegion = useCallback(
		(region: PdfLayoutRegion) => {
			scrollRef.current?.scrollToPage({
				pageNumber: region.pageIndex + 1,
				behavior: "instant",
			});
			setFocusedLayoutRegion(
				docId,
				region.id,
				{
					pageIndex: region.pageIndex,
					bbox: region.bbox,
					kind: region.kind,
				},
				{ flash: true },
			);
		},
		[docId],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: engineRef/docCapRef are injected stable refs (fresh EmbedPDF scope objects per render, never deps).
	const handleRenderLayoutThumb = useCallback(
		async (region: PdfLayoutRegion) => {
			const eng = engineRef.current;
			const docs = docCapRef.current;
			if (!eng || !docs) return null;
			if (!docs.isDocumentOpen(docId)) return null;
			const document = docs.getDocument(docId);
			if (!document) return null;
			try {
				const image = await renderPdfRegionPromptImage({
					engine: eng,
					document,
					pageIndex: region.pageIndex,
					region: region.bbox,
					maxEdgePx: 360,
				});
				if (!docs.isDocumentOpen(docId)) return null;
				return image;
			} catch {
				return null;
			}
		},
		[docId],
	);

	const {
		reflowBusy,
		reflowReady,
		reflowOutput,
		exportTranslatedPdf,
		layoutTranslateItemsByPage,
		layoutTranslatePageStateByPage,
		layoutTranslateRunning,
		layoutTranslateRetranslating,
		retranslateWithCurrent,
		layoutTranslatePreparing,
		layoutTranslateWaiting,
		layoutTranslateQueued,
		layoutTranslateActive,
		layoutTranslateLabel,
		layoutTranslatePendingRequired,
		layoutTranslateFromCache,
		layoutTranslateStatus,
		layoutTranslatePartial,
		retryReflow,
		layoutTranslateProgress,
		layoutTranslatePageCounts,
		toggleLayoutTranslate,
		ensureLayoutTranslate,
		showLayoutTranslate,
		cancelLayoutTranslate,
		togglePageLayoutTranslate,
		retryPageLayoutTranslate,
	} = usePdfLayoutTranslate({
		deferPdf,
		reflowContext: () => {
			const engine = engineRef.current,
				document = docCapRef.current?.getDocument(docId);
			return engine && document ? { engine, document } : null;
		},
		docId,
		layoutRawRegions,
		translationPane,
		paperAbsPath,
		paperRelPath,
		paperKey,
		vaultPath,
		pdfBytes,
		onRequestLayout:
			isRemotePaper || plainViewer
				? undefined
				: () =>
						startLayoutAnalysisRef.current({
							force: false,
							showOverlay: false,
							asBackgroundTask: true,
							notifyOnError: true,
						}),
	});

	return {
		reflowBusy,
		reflowReady,
		reflowOutput,
		exportTranslatedPdf,
		layoutOverlayVisible,
		layoutRawRegions,
		selectableRegionsByPage,
		rawRegionsByPage,
		startLayoutAnalysisRef,
		layoutDocRegions,
		layoutTaskRef,
		handleAnalyzeLayout,
		handleJumpToLayoutRegion,
		handleRenderLayoutThumb,
		layoutIndex,
		figureCopyRegionsByPage,
		handleEnsureLayoutImages,
		layoutTranslateItemsByPage,
		layoutTranslatePageStateByPage,
		layoutTranslateRunning,
		layoutTranslateRetranslating,
		retranslateWithCurrent,
		layoutTranslatePreparing,
		layoutTranslateWaiting,
		layoutTranslateQueued,
		layoutTranslateActive,
		layoutTranslateLabel,
		layoutTranslatePendingRequired,
		layoutTranslateFromCache,
		layoutTranslateStatus,
		layoutTranslatePartial,
		retryReflow,
		layoutTranslateProgress,
		layoutTranslatePageCounts,
		toggleLayoutTranslate,
		ensureLayoutTranslate,
		showLayoutTranslate,
		cancelLayoutTranslate,
		togglePageLayoutTranslate,
		retryPageLayoutTranslate,
	};
}
