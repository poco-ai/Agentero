import { createPluginRegistration, refreshPages } from "@embedpdf/core";
import { EmbedPDF, useCapability, useRegistry } from "@embedpdf/core/react";
import type { PageTextSlice, PdfEngine } from "@embedpdf/models";
import { AiManagerPluginPackage } from "@embedpdf/plugin-ai-manager/react";
import {
	BookmarkPluginPackage,
	useBookmarkCapability,
} from "@embedpdf/plugin-bookmark/react";
import {
	DocumentContent,
	DocumentManagerPluginPackage,
	useDocumentManagerCapability,
} from "@embedpdf/plugin-document-manager/react";
import {
	GlobalPointerProvider,
	InteractionManagerPluginPackage,
	useInteractionManagerCapability,
} from "@embedpdf/plugin-interaction-manager/react";
import {
	LayoutAnalysisPluginPackage,
	useLayoutAnalysisCapability,
} from "@embedpdf/plugin-layout-analysis/react";
import { RenderPluginPackage } from "@embedpdf/plugin-render/react";
import {
	type PageLayout,
	ScrollPluginPackage,
	ScrollStrategy,
	useScroll,
	useScrollCapability,
} from "@embedpdf/plugin-scroll/react";
import { SearchPluginPackage, useSearch } from "@embedpdf/plugin-search/react";
import {
	SelectionPluginPackage,
	useSelectionCapability,
} from "@embedpdf/plugin-selection/react";
import { SpreadMode, SpreadPluginPackage } from "@embedpdf/plugin-spread/react";
import { TilingPluginPackage } from "@embedpdf/plugin-tiling/react";
import { ViewportPluginPackage } from "@embedpdf/plugin-viewport/react";
import {
	useZoom,
	ZoomGestureWrapper,
	ZoomMode,
	ZoomPluginPackage,
} from "@embedpdf/plugin-zoom/react";
import {
	lazy,
	memo,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { PageSkeleton } from "@/components/ui/skeleton";
import { PdfBottomBar } from "@/components/viewer/pdf/chrome/pdf-bottom-bar";
import { PdfCardStack } from "@/components/viewer/pdf/chrome/pdf-card-stack";
import { PdfElementSelectionHint } from "@/components/viewer/pdf/chrome/pdf-element-selection-hint";
import { PdfFiguresPanel } from "@/components/viewer/pdf/chrome/pdf-figures-panel";
import { PdfFindBar } from "@/components/viewer/pdf/chrome/pdf-find-bar";
import { PdfJumpBackChip } from "@/components/viewer/pdf/chrome/pdf-jump-back-chip";
import { PdfLeftToolbar } from "@/components/viewer/pdf/chrome/pdf-left-toolbar";
import { PdfOutlinePanel } from "@/components/viewer/pdf/chrome/pdf-outline-panel";
import { PdfReferencesPanel } from "@/components/viewer/pdf/chrome/pdf-references-panel";
import { PdfToolbar } from "@/components/viewer/pdf/chrome/pdf-toolbar";
import { usePdfEngineContext } from "@/components/viewer/pdf/engine-provider";
import { usePaperReadingProgress } from "@/components/viewer/pdf/hooks/use-paper-reading-progress";
import { usePdfActiveAnchors } from "@/components/viewer/pdf/hooks/use-pdf-active-anchors";
import { usePdfAskThreads } from "@/components/viewer/pdf/hooks/use-pdf-ask-threads";
import {
	usePageBookmarks,
	usePdfBookmarkEditor,
} from "@/components/viewer/pdf/hooks/use-pdf-bookmark-editor";
import { usePdfCards } from "@/components/viewer/pdf/hooks/use-pdf-cards";
import { usePdfChromeVisibility } from "@/components/viewer/pdf/hooks/use-pdf-chrome-visibility";
import { usePdfCommentRail } from "@/components/viewer/pdf/hooks/use-pdf-comment-rail";
import { usePdfElementSelection } from "@/components/viewer/pdf/hooks/use-pdf-element-selection";
import { usePdfFind } from "@/components/viewer/pdf/hooks/use-pdf-find";
import { usePdfHighlights } from "@/components/viewer/pdf/hooks/use-pdf-highlights";
import { usePdfImmersivePosition } from "@/components/viewer/pdf/hooks/use-pdf-immersive-position";
import { usePdfJumpBack } from "@/components/viewer/pdf/hooks/use-pdf-jump-back";
import { usePdfLayoutCluster } from "@/components/viewer/pdf/hooks/use-pdf-layout-cluster";
import { usePdfLeftPanels } from "@/components/viewer/pdf/hooks/use-pdf-left-panels";
import { usePdfLinkInk } from "@/components/viewer/pdf/hooks/use-pdf-link-ink";
import { usePdfLinkPreviews } from "@/components/viewer/pdf/hooks/use-pdf-link-previews";
import { usePdfMarkActions } from "@/components/viewer/pdf/hooks/use-pdf-mark-actions";
import { usePdfMarksIo } from "@/components/viewer/pdf/hooks/use-pdf-marks-io";
import { usePdfNavigation } from "@/components/viewer/pdf/hooks/use-pdf-navigation";
import {
	railEditFromComment,
	usePdfNoteEditor,
} from "@/components/viewer/pdf/hooks/use-pdf-note-editor";
import { usePdfOutline } from "@/components/viewer/pdf/hooks/use-pdf-outline";
import { usePdfPageText } from "@/components/viewer/pdf/hooks/use-pdf-page-text";
import { usePdfPaperTone } from "@/components/viewer/pdf/hooks/use-pdf-paper-tone";
import { usePdfPinAnchors } from "@/components/viewer/pdf/hooks/use-pdf-pin-anchors";
import { usePdfReadingMode } from "@/components/viewer/pdf/hooks/use-pdf-reading-mode";
import {
	usePdfReadingViewState,
	usePdfReadingViewSync,
} from "@/components/viewer/pdf/hooks/use-pdf-reading-view";
import { usePdfScrollSync } from "@/components/viewer/pdf/hooks/use-pdf-scroll-sync";
import { usePdfSelectionActions } from "@/components/viewer/pdf/hooks/use-pdf-selection-actions";
import { usePdfSelectionTranslate } from "@/components/viewer/pdf/hooks/use-pdf-selection-translate";
import { useSentenceGlyphRects } from "@/components/viewer/pdf/hooks/use-pdf-sentence-glyph-rects";
import { usePdfSmartHighlights } from "@/components/viewer/pdf/hooks/use-pdf-smart-highlights";
import { usePdfSyncTex } from "@/components/viewer/pdf/hooks/use-pdf-synctex";
import { usePdfTextSelection } from "@/components/viewer/pdf/hooks/use-pdf-text-selection";
import { usePdfTranslationSelection } from "@/components/viewer/pdf/hooks/use-pdf-translation-selection";
import { usePdfViewerHandle } from "@/components/viewer/pdf/hooks/use-pdf-viewer-handle";
import {
	usePdfJumpFlash,
	usePdfViewerOverlays,
} from "@/components/viewer/pdf/hooks/use-pdf-viewer-overlays";
import { usePdfVisualMarks } from "@/components/viewer/pdf/hooks/use-pdf-visual-marks";
import { usePdfZoomControls } from "@/components/viewer/pdf/hooks/use-pdf-zoom-controls";
import { useReflowDisplayDocument } from "@/components/viewer/pdf/hooks/use-reflow-display-document";
import { useStableDerived } from "@/components/viewer/pdf/hooks/use-stable-derived";
import { PdfPageBitmapCacheLifecycle } from "@/components/viewer/pdf/layers/agentero-render-layer";
import {
	excludeOverlappingPdfTextLinks,
	type PdfTextLink,
} from "@/components/viewer/pdf/layers/citation-links";
import { COMMENT_RAIL_WIDTH_PX } from "@/components/viewer/pdf/layers/comment-cards-layer";
import { LayoutElementActions } from "@/components/viewer/pdf/layers/layout-element-actions";
import { PDF_LINK_ANNOTATION_CONFIG } from "@/components/viewer/pdf/layers/link-annotation";
import {
	type PdfPageHandlers,
	PdfPageLayers,
	type PdfPageLayoutSlice,
	type PdfPageMarksSlice,
	type PdfPageModeSlice,
} from "@/components/viewer/pdf/layers/page-layers";
import { layoutElementActionStore } from "@/components/viewer/pdf/layout-element-action-store";
import {
	reportLayoutSourcePeekHoldEnd,
	reportLayoutSourcePeekHoldStart,
	reportLayoutSourcePeekPress,
} from "@/components/viewer/pdf/layout-source-peek";
import { buildMarksIndex } from "@/components/viewer/pdf/marks-index";
import { PdfTranslationViewerInner } from "@/components/viewer/pdf/pdf-translation-viewer-inner";
import { BilingualReader } from "@/components/viewer/pdf/reader/bilingual-reader";
import { readerFindText } from "@/components/viewer/pdf/reader/reader-selection";
import { renderPdfRegionPromptImage } from "@/components/viewer/pdf/region-crop";
import type {
	PdfDocumentLoadResult,
	PdfViewerInnerProps,
	PdfViewerProps,
} from "@/components/viewer/pdf/types";
import { ActiveCardScrollSync } from "@/components/viewer/pdf/viewport/active-card-scroll-sync";
import { DockviewViewport } from "@/components/viewer/pdf/viewport/dockview-viewport";
import { KeyboardScrollHandler } from "@/components/viewer/pdf/viewport/keyboard-scroll-handler";
import { PanDragHandler } from "@/components/viewer/pdf/viewport/pan-handler";
import { PdfHistoryKeyHandler } from "@/components/viewer/pdf/viewport/pdf-history-key-handler";
import { PdfScroller } from "@/components/viewer/pdf/viewport/pdf-scroller";
import { RailPeek } from "@/components/viewer/pdf/viewport/rail-peek";
import { WheelZoomHandler } from "@/components/viewer/pdf/viewport/wheel-zoom-handler";
import {
	useLibraryStore,
	useSettings,
	useUiStore,
} from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import { matchesVault } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { subscribeLiveJobs } from "@/lib/jobs/job-store";
import { isPdfViewerSource } from "@/lib/paper";
import { arxivUrls } from "@/lib/paper/arxiv";
import { lookupSubmit } from "@/lib/paper/import-actions";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import { embedPdfDocumentId } from "@/lib/pdf/document-id";
import { resolvePdfDragEndpoint } from "@/lib/pdf/drag-endpoint";
import {
	PdfAnnotationPlugin,
	PdfAnnotationPluginPackage,
} from "@/lib/pdf/highlight/annotation-plugin";
import { PdfHistoryPluginPackage } from "@/lib/pdf/highlight/history";
import { HIGHLIGHT_HEX_LIST } from "@/lib/pdf/highlight/palette";
import { partitionHighlightPaint } from "@/lib/pdf/highlight/translated-geometry";
import type { JumpDestPoint } from "@/lib/pdf/jump-highlight";
import {
	buildLayoutRegionMarkdownMap,
	getPdfAiRuntime,
	layoutAnalysisStore,
	layoutDocumentKey,
	layoutSentenceScope,
	type PdfLayoutRegion,
} from "@/lib/pdf/layout";
import {
	clearTranslatedLinkSource,
	publishTranslatedLinkSource,
} from "@/lib/pdf/layout/translated-link-source";
import { withOcrIndex } from "@/lib/pdf/ocr-engine";
import type { PdfReloadPosition } from "@/lib/pdf/reload-position";
import { pickPdfSearchDocumentId } from "@/lib/pdf/search-target";
import type { ActiveSelectionCard } from "@/lib/pdf/selection";
import { isSelectionInsertionRegion } from "@/lib/pdf/selection-appearance";
import { filterMarksForPdf, MAIN_PDF_KEY } from "@/lib/pdf/source-pdf";
import { resolveSupplementFigureUrl } from "@/lib/pdf/supplement-figure-url";
import {
	tintedTranslateRecords,
	translateHighlightsByPage as translateHighlightsByPageOf,
	translateHighlightsFingerprint,
} from "@/lib/pdf/translate/highlights";
import { PDF_ZOOM_MAX, PDF_ZOOM_MIN } from "@/lib/pdf/zoom";
import { notifyError } from "@/lib/platform/notify";
import { markOnce } from "@/lib/platform/perf";
import { loadSettings } from "@/lib/settings";
import { domSelectionSeed } from "@/lib/shell/find-seed";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { wikiTargetForPaper } from "@/lib/wiki/annotation-link";
import { openWebLink } from "@/lib/workspace/open-web-link";

export type {
	PdfViewerHandle,
	PdfViewerProps,
} from "@/components/viewer/pdf/types";

/** Report a committed load outcome without side effects in the render callback. */
function PdfReadyMark({
	ok,
	message,
	onDocumentLoad,
}: {
	ok: boolean;
	message?: string;
	onDocumentLoad?: (result: PdfDocumentLoadResult) => void;
}) {
	useEffect(() => {
		markOnce("pdf_first_page", { anchor: "open", ok });
		onDocumentLoad?.(ok ? { ok: true } : { ok: false, message: message ?? "" });
	}, [ok, message, onDocumentLoad]);
	return null;
}

const PlainPdfViewer = lazy(async () => {
	try {
		return await import("./plain-pdf-viewer");
	} catch (error) {
		console.warn(
			"EmbedPDF v3 failed to load, using compatibility viewer",
			error,
		);
		return {
			default: ({ legacy }: PdfViewerProps & { legacy: React.ReactElement }) =>
				legacy,
		};
	}
});

export const PdfViewer = memo(function PdfViewer(props: PdfViewerProps) {
	const { t } = useTranslation("viewer");
	const legacy = <PaperPdfViewer {...props} />;
	// Paper overlays and custom reading controls need the v2 plugin registry.
	if (
		!props.plainViewer ||
		props.renderReadingControls ||
		props.translationOnly ||
		props.translationPane ||
		props.isRemotePaper ||
		props.embeddedTarget ||
		props.paperAbsPath ||
		(!props.sourceBytes && !isPdfViewerSource(props.source))
	)
		return legacy;
	const loadingFallback = props.loadingFallback ?? (
		<PageSkeleton label={t("pdf.loading")} />
	);
	return (
		<Suspense fallback={loadingFallback}>
			<PlainPdfViewer
				{...props}
				loadingFallback={loadingFallback}
				legacy={legacy}
			/>
		</Suspense>
	);
});

/**
 * PDF viewer built on EmbedPDF (headless, PDFium/WASM). The engine is shared
 * app-wide via {@link usePdfEngineContext}; each tab mounts its own
 * `<EmbedPDF>` provider keyed by `docId` so scroll/zoom/selection/annotation
 * state stays isolated across the persistent tab set.
 *
 * Highlights/批注 are EmbedPDF annotations (persisted to
 * `marks/annotations.json`). Ask (AI Q&A) and Translate stay app-specific
 * overlays, re-sourced from the selection plugin and persisted as
 * `marks/<id>.json`.
 */
const PaperPdfViewer = memo(function PaperPdfViewer(props: PdfViewerProps) {
	const { t } = useTranslation("viewer");
	const reloadPositionRef = useRef<PdfReloadPosition | null>(null);
	const {
		engine,
		isLoading: engineLoading,
		error: engineError,
		retry: retryEngine,
	} = usePdfEngineContext();

	const source = isPdfViewerSource(props.source) ? props.source.trim() : null;
	const sourceBytes = props.sourceBytes ?? null;
	const baseDocId =
		props.docId?.trim() ||
		props.paperRelPath ||
		props.paperAbsPath ||
		source ||
		"pdf";
	// Local buffers get a per-read revision id: the app-wide PDFium engine
	// caches documents by `documentId`, so a reloaded buffer (TeX recompile /
	// external overwrite) must register under a fresh id or the engine re-uses
	// the stale document and drops the new bytes. See `embedPdfDocumentId`.
	const docId = embedPdfDocumentId(baseDocId, sourceBytes);

	// Make a private copy of the PDF bytes for this EmbedPDF mount. The worker
	// engine may structured-clone/transfer the buffer; sharing the same
	// ArrayBuffer with another pane or across a StrictMode remount can leave us
	// with a detached buffer on the second open. The copy is created once per
	// prop identity; if slicing fails (already detached) we fall back to the URL.
	const pdfBuffer = useMemo(() => {
		if (!sourceBytes) return null;
		try {
			return sourceBytes.slice(0);
		} catch {
			return null;
		}
	}, [sourceBytes]);
	const effectiveSourceBytes = pdfBuffer ?? sourceBytes;

	const { vaultPath, paperRelPath, sourcePdfKey } = props;
	const readerEngine = useMemo(() => {
		return engine &&
			vaultPath &&
			!isRemoteVaultHandle(vaultPath) &&
			paperRelPath &&
			!props.translationOnly &&
			!props.isRemotePaper &&
			!sourcePdfKey?.startsWith("attachments/")
			? withOcrIndex(engine, docId, vaultPath, paperRelPath)
			: engine;
	}, [
		engine,
		docId,
		vaultPath,
		paperRelPath,
		sourcePdfKey,
		props.translationOnly,
		props.isRemotePaper,
	]);
	const translationOnly = Boolean(props.translationOnly);
	const plugins = useMemo(() => {
		if (!source && !effectiveSourceBytes) return null;
		// Prefer bytes (no fetch step); fall back to a URL (remote https).
		const initialDocument = effectiveSourceBytes
			? { buffer: effectiveSourceBytes, documentId: docId, name: docId }
			: { url: source as string, documentId: docId, name: docId };
		// Translation pane only needs raster + scroll/zoom + search. Skipping
		// selection, annotation, and ONNX layout avoids a second full viewer tax
		// when dual-pane translation opens beside the source.
		//
		// Reading mode is a snapshot at registration so the first layout already
		// matches the stored preference (no vertical→horizontal flash); later
		// changes are applied live by `usePdfReadingMode`.
		const reading = loadSettings();
		const core = [
			createPluginRegistration(DocumentManagerPluginPackage, {
				initialDocuments: [initialDocument],
			}),
			createPluginRegistration(ViewportPluginPackage),
			// Must precede the scroll plugin: its constructor resolves the
			// optional spread plugin to group pages into one/two-page rows.
			createPluginRegistration(SpreadPluginPackage, {
				defaultSpreadMode:
					reading.pdfScrollStrategy === "paginated"
						? SpreadMode.None
						: reading.pdfSpreadMode === "odd"
							? SpreadMode.Odd
							: reading.pdfSpreadMode === "even"
								? SpreadMode.Even
								: SpreadMode.None,
			}),
			createPluginRegistration(ScrollPluginPackage, {
				// Manifest default (4) keeps ~8 off-screen pages mounted, and every
				// mounted page re-renders whenever the scroller layout changes.
				defaultBufferSize: translationOnly ? 1 : 2,
				defaultStrategy:
					reading.pdfScrollStrategy === "horizontal"
						? ScrollStrategy.Horizontal
						: ScrollStrategy.Vertical,
			}),
			createPluginRegistration(RenderPluginPackage, {
				// Skip PNG encoding for opaque page rasters; crops explicitly use PNG.
				defaultImageType: "image/bmp",
			}),
			// Smaller tiles bound non-preemptible PDFium renders on heavy pages
			// without lowering pixel density.
			createPluginRegistration(TilingPluginPackage, { tileSize: 512 }),
			createPluginRegistration(ZoomPluginPackage, {
				defaultZoomLevel: ZoomMode.FitWidth,
				minZoom: PDF_ZOOM_MIN,
				maxZoom: PDF_ZOOM_MAX,
			}),
			createPluginRegistration(InteractionManagerPluginPackage),
			createPluginRegistration(SearchPluginPackage),
		];
		const interactive = [
			...core,
			createPluginRegistration(SelectionPluginPackage, {
				resolveDragEndpoint: resolvePdfDragEndpoint,
				maxCachedGeometries: 10,
				// Text selection is enough for the floating menu. EmbedPDF's built-in
				// marquee can be triggered by slight misses around glyphs and paints a
				// large blue rectangle over the page; visual region annotation uses our
				// explicit ScanSearch mode instead.
				marquee: { enabled: false },
			}),
			createPluginRegistration(PdfHistoryPluginPackage),
			createPluginRegistration(PdfAnnotationPluginPackage, {
				...PDF_LINK_ANNOTATION_CONFIG,
				annotationAuthor: "Agentero",
				colorPresets: HIGHLIGHT_HEX_LIST,
				selectAfterCreate: false,
				deactivateToolAfterCreate: true,
			}),
		];
		// Native translated selection uses annotation/history without a PDF text layer.
		if (translationOnly) return interactive;
		return [
			...interactive,
			createPluginRegistration(BookmarkPluginPackage),
			// Experimental: on-device layout (image/table/formula) via ONNX.
			// Model lives under XDG cache (startup prefetch: ModelScope → HF).
			createPluginRegistration(AiManagerPluginPackage, {
				runtime: getPdfAiRuntime(),
			}),
			createPluginRegistration(LayoutAnalysisPluginPackage, {
				// Match sidebar default min confidence (30%).
				layoutThreshold: 0.3,
				tableStructure: false,
				autoAnalyze: false,
				renderScale: 2,
			}),
		];
	}, [source, effectiveSourceBytes, docId, translationOnly]);

	const hostClass = cn(
		"relative flex h-full min-h-0 flex-col bg-muted/40",
		props.className,
	);

	if (!source && !sourceBytes) {
		return (
			<div id="agentero-pdf-host" className={hostClass}>
				<p className="p-6 text-center text-muted-foreground text-sm">
					{t("pdf.empty")}
				</p>
			</div>
		);
	}

	if (engineError) {
		return (
			<div id="agentero-pdf-host" className={hostClass}>
				<PdfReadyMark ok={false} />
				{props.renderLoadError?.({
					stage: "engine",
					message: engineError.message,
					retry: retryEngine,
				}) ?? (
					<p className="p-6 text-destructive text-sm">
						{engineError.message || t("pdf.loadError")}
					</p>
				)}
			</div>
		);
	}

	if (engineLoading || !engine || !plugins) {
		return (
			<div id="agentero-pdf-host" className={hostClass}>
				{props.loadingFallback ?? <PageSkeleton label={t("pdf.loading")} />}
			</div>
		);
	}

	return (
		<div id="agentero-pdf-host" className={hostClass}>
			<EmbedPDF
				key={`${docId}::${source ?? "buffer"}`}
				engine={readerEngine ?? engine}
				plugins={plugins}
			>
				<PdfPageBitmapCacheLifecycle />
				<DocumentContent documentId={docId}>
					{({ isLoaded, isLoading, isError, documentState }) => {
						if (isError) {
							console.error(
								`[PdfViewer ${docId}] document load error:`,
								documentState.error,
								documentState.errorDetails,
							);
							return (
								<>
									<PdfReadyMark
										ok={false}
										message={documentState.error ?? ""}
										onDocumentLoad={props.onDocumentLoad}
									/>
									{props.renderLoadError?.({
										stage: "document",
										message: documentState.error ?? "",
									}) ?? (
										<p className="p-6 text-center text-destructive text-sm">
											{t("pdf.loadError")}
											{documentState.error ? `: ${documentState.error}` : null}
										</p>
									)}
								</>
							);
						}
						if (!isLoaded) {
							if (props.loadingFallback) return props.loadingFallback;
							return isLoading ? (
								<PageSkeleton label={t("pdf.loading")} />
							) : (
								<p className="p-6 text-center text-muted-foreground text-sm">
									{t("pdf.empty")}
								</p>
							);
						}
						return (
							<>
								<PdfReadyMark ok onDocumentLoad={props.onDocumentLoad} />
								{props.translationOnly ? (
									<PdfTranslationViewerInner
										{...props}
										docId={docId}
										baseDocId={baseDocId}
										sourceBytes={effectiveSourceBytes}
										pdfCacheBytes={props.sourceBytes ?? null}
									/>
								) : (
									<PdfViewerInner
										engine={readerEngine ?? engine}
										{...props}
										docId={docId}
										baseDocId={baseDocId}
										sourceBytes={effectiveSourceBytes}
										pdfCacheBytes={props.sourceBytes ?? null}
										reloadPositionRef={reloadPositionRef}
									/>
								)}
							</>
						);
					}}
				</DocumentContent>
			</EmbedPDF>
		</div>
	);
});

function PdfViewerInner({
	engine,
	docId,
	baseDocId,
	embeddedTarget,
	embeddedTargetRequest,
	insetCommentCards = false,
	rememberReadingPosition = true,
	readingPositionKey,
	renderReadingControls,
	sourceBytes = null,
	paperAbsPath = null,
	sourcePdfKey,
	paperRelPath = null,
	vaultPath = null,
	pdfCacheBytes = null,
	paperMeta: paperMetaProp = null,
	isActive = true,
	isRemotePaper = false,
	plainViewer = false,
	showBottomBar = false,
	translationPane = false,
	translationOnly = false,
	texRootPath = null,
	pdfPath = null,
	syncTexScope,
	cloudSyncBackward,
	reloadPositionRef,
	importIdentifier,
	onOpenSettings,
	onHandle,
	onHighlightsChange,
	onAsksChange,
	onVisualTracesChange,
}: PdfViewerInnerProps & { engine: PdfEngine }) {
	const { t } = useTranslation("viewer");
	// The writing preview does not paint sentence hover; only the reading
	// viewer follows this setting.
	const pdfSentenceHover = useSettings((s) => s.pdfSentenceHover);
	const commentDisplay = useSettings((s) => s.pdfCommentDisplay);
	const readingSentenceLayer = syncTexScope !== "writing";
	const [importBusy, setImportBusy] = useState(false);
	// Parent often passes inline lambdas; keep latest in refs so data effects
	// do not re-fire every parent render (was Maximum update depth exceeded).
	const onAsksChangeRef = useRef(onAsksChange);
	onAsksChangeRef.current = onAsksChange;
	const onVisualTracesChangeRef = useRef(onVisualTracesChange);
	onVisualTracesChangeRef.current = onVisualTracesChange;
	const onHighlightsChangeRef = useRef(onHighlightsChange);
	onHighlightsChangeRef.current = onHighlightsChange;

	const { provides: zoom, state: zoomState } = useZoom(docId);
	const { provides: scroll, state: scrollState } = useScroll(docId);
	usePdfScrollSync(docId);
	usePdfReadingMode(docId);
	const { provides: selectionCap } = useSelectionCapability();
	const { registry } = useRegistry();
	useEffect(() => {
		if (
			!registry ||
			!selectionCap ||
			!vaultPath ||
			!paperRelPath ||
			translationOnly ||
			sourcePdfKey?.startsWith("attachments/")
		)
			return;
		return subscribeLiveJobs((job) => {
			if (
				job.kind !== "parseBody" ||
				job.state !== "succeeded" ||
				job.paperPath !== paperRelPath ||
				!matchesVault(vaultPath, job.vaultId, job.vaultPath)
			)
				return;
			// Empty pages may already have been visited before OCR finished.
			const pages = Object.keys(selectionCap.getState(docId).geometry).map(
				Number,
			);
			if (pages.length)
				registry.getStore().dispatch(refreshPages(docId, pages));
		});
	}, [
		registry,
		selectionCap,
		docId,
		vaultPath,
		paperRelPath,
		sourcePdfKey,
		translationOnly,
	]);
	const { provides: interactionCap } = useInteractionManagerCapability();
	const { provides: annotationCap } = useCapability<PdfAnnotationPlugin>(
		PdfAnnotationPlugin.id,
	);
	const { provides: docCap } = useDocumentManagerCapability();
	const { provides: bookmarkCap } = useBookmarkCapability();
	const { provides: layoutCap } = useLayoutAnalysisCapability();

	// EmbedPDF's useScroll calls forDocument() every render and returns a fresh
	// scope object (createScrollScope). Never put `scroll` in useEffect deps —
	// only primitive readiness (scrollReady) or scrollState fields.
	const scrollRef = useRef(scroll);
	scrollRef.current = scroll;
	const scrollReady = Boolean(scroll);
	const layoutCapRef = useRef(layoutCap);
	layoutCapRef.current = layoutCap;
	// Zoom capability behind a ref for stable chrome callbacks (the scope
	// object, like scroll, is re-created per render).
	const zoomCapRef = useRef(zoom);
	zoomCapRef.current = zoom;

	// Keep EmbedPDF's raw LayoutAnalysisLayer off. Sidecar cache hits never
	// repopulate plugin page layouts, so that layer would stay empty; we paint
	// post-merge store regions instead (same set as Figures / hover targets).
	// Uses the capability (registry lookup, no plugin-state subscription):
	// the useLayoutAnalysis hook subscribes to per-page analysis state, so
	// each ONNX page result re-rendered the whole viewer.
	useEffect(() => {
		layoutCap?.setLayoutOverlayVisible(false);
	}, [layoutCap]);
	const engineRef = useRef(engine);
	engineRef.current = engine;
	const docCapRef = useRef(docCap);
	docCapRef.current = docCap;
	const captureRegion = useCallback(
		async (pageIndex: number, region: PdfAskNormalizedRect) => {
			const engine = engineRef.current;
			const document = docCapRef.current?.getDocument(docId);
			if (!engine || !document) throw new Error(t("pdfExplain.cropFailed"));
			return renderPdfRegionPromptImage({
				engine,
				document,
				pageIndex,
				region,
			});
		},
		[docId, t],
	);

	const pageGeometry = useCallback(
		(pageIndex: number) => ({
			geometry: selectionCap?.getState(docId).geometry[pageIndex],
			size:
				docCapRef.current?.getDocument(docId)?.pages[pageIndex]?.size ?? null,
		}),
		[docId, selectionCap],
	);

	const readText = useCallback(
		async (slices: PageTextSlice[]) => {
			const engine = engineRef.current;
			const document = docCapRef.current?.getDocument(docId);
			if (!engine || !document) throw new Error("PDF closed");
			return engine.getTextSlices(document, slices).toPromise();
		},
		[docId],
	);

	const pdfPage = scrollState.currentPage || 1;
	const totalPages = scrollState.totalPages || 0;

	/** Sidebar / citation focus → PDF outline (stable refs only — no fresh objects). */
	const focusedLayoutRegion = useStore(layoutAnalysisStore, (s) => {
		if (s.focused?.documentId !== docId) return null;
		const focused = s.focused;
		if (!focused) return null;
		if (focused.region) return focused.region;
		// byDocument is keyed by the revision-stripped base id.
		const result = s.byDocument[layoutDocumentKey(docId)];
		if (!result) return null;
		return (
			result.regions.find((r) => r.id === focused.regionId) ??
			result.rawRegions.find((r) => r.id === focused.regionId) ??
			null
		);
	});
	const focusedLayoutFlash = useStore(
		layoutAnalysisStore,
		(s) => s.focused?.documentId === docId && Boolean(s.focused.flash),
	);
	const focusedLayoutFlashToken = useStore(layoutAnalysisStore, (s) =>
		s.focused?.documentId === docId ? (s.focused.flashToken ?? 0) : 0,
	);
	const focusedLayoutFlashOut = useStore(
		layoutAnalysisStore,
		(s) => s.focused?.documentId === docId && Boolean(s.focused.flashOut),
	);
	const zoomLevel = zoomState.currentZoomLevel || 1;

	const { pdfTone, setPdfTone } = usePdfPaperTone();
	const { zoomRef } = usePdfZoomControls(zoomLevel);

	const paperKey = paperRelPath || paperAbsPath || null;
	const isAttachmentPdf = Boolean(sourcePdfKey?.startsWith("attachments/"));
	// Layout analysis, full-document translation, reading view mode, and outline
	// sidecars belong to the main paper PDF; attachments run isolated in-viewer
	// without reading or overwriting `{paper}/source/layout*.json`.
	const layoutPaperAbsPath = isAttachmentPdf ? null : paperAbsPath;
	const layoutPaperRelPath = isAttachmentPdf ? null : paperRelPath;
	const layoutPaperKey = isAttachmentPdf
		? (pdfPath ?? (paperKey ? `${paperKey}::${sourcePdfKey}` : docId))
		: paperKey;
	const translationPaneTarget = isAttachmentPdf
		? (pdfPath ?? null)
		: paperAbsPath;

	// Catalog title + link for the ask card's external "open in chat" query.
	const paperMetaByRelPath = useLibraryStore((s) => s.paperMetaByRelPath);
	const pdfScrollStrategy = useSettings((s) => s.pdfScrollStrategy);
	const autoTranslateSelection = useSettings(
		(s) => s.translate.autoTranslateSelection,
	);
	const readingViewState = usePdfReadingViewState({
		docId,
		baseDocId,
		paperAbsPath: translationPaneTarget,
		paperKey: layoutPaperKey,
		pdfPage,
		translationPane,
		translationOnly,
		plainViewer,
		isRemotePaper,
		docCap,
	});
	const {
		documentSurface,
		viewMode,
		readerEnabled,
		readerDocument,
		showTranslatedPages,
		readerRef,
		readerPosition,
		setReaderPage,
		readerScale,
		setReaderScale,
		currentPage,
		matches,
		setMatches,
	} = readingViewState;
	const smartHighlightEnabled = useSettings((s) => s.decision.smartHighlight);
	const paperMeta = useMemo(() => {
		if (paperMetaProp) return paperMetaProp;
		if (!paperRelPath) return undefined;
		const key = paperRelPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
		return paperMetaByRelPath.get(key);
	}, [paperMetaProp, paperRelPath, paperMetaByRelPath]);
	const paperTitle = paperMeta?.title;
	/** Default file name for the "export annotated PDF" save dialog. */
	const defaultExportName = useMemo(() => {
		const raw =
			paperTitle?.trim() ||
			paperRelPath
				?.replace(/\\/g, "/")
				.split("/")
				.pop()
				?.replace(/\.pdf$/i, "") ||
			paperAbsPath
				?.replace(/\\/g, "/")
				.split("/")
				.pop()
				?.replace(/\.pdf$/i, "") ||
			"annotated";
		const safe = raw.replace(/[\\/:*?"<>|]+/g, "_").trim();
		return safe.slice(0, 100) || "annotated";
	}, [paperTitle, paperRelPath, paperAbsPath]);
	/** Resolvable wiki target for comment-rail copy-link/copy-embed. */
	const commentWikiTarget = useMemo(() => {
		if (!paperRelPath) return null;
		return wikiTargetForPaper(paperRelPath, paperRelPath);
	}, [paperRelPath]);
	const paperLink = useMemo(() => {
		if (!paperMeta) return undefined;
		if (paperMeta.arxiv_id) return arxivUrls(paperMeta.arxiv_id)?.abs;
		return (
			paperMeta.source_url ??
			paperMeta.html_url ??
			paperMeta.pdf_url ??
			undefined
		);
	}, [paperMeta]);
	/**
	 * Figure supplements often live on the web, not in the PDF. Link text may
	 * still name a main figure ("Figure 5—figure supplement 1", "Fig. S1"), so
	 * resolve the supplement to a publisher permalink/image when the DOI maps
	 * stably; otherwise the crossref hook suppresses the main-figure crop.
	 */
	const supplementFigureUrl = useMemo(() => {
		if (!paperMeta) return undefined;
		const identity = {
			doi: paperMeta.doi,
			source_url: paperMeta.source_url,
			html_url: paperMeta.html_url,
		};
		return (figure: number, supplement: number) =>
			resolveSupplementFigureUrl(identity, figure, supplement);
	}, [paperMeta]);
	const handleImportToLibrary = useCallback(async () => {
		if (!importIdentifier || importBusy) return;
		setImportBusy(true);
		try {
			await lookupSubmit([importIdentifier]);
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setImportBusy(false);
		}
	}, [importIdentifier, importBusy]);

	const {
		pageField,
		setPageField,
		pageFocusedRef,
		goToPage,
		goToRegion,
		commitPageField,
	} = usePdfNavigation({
		docId,
		baseDocId,
		embeddedTarget,
		embeddedTargetRequest,
		docCapRef,
		paperKey: rememberReadingPosition ? (readingPositionKey ?? paperKey) : null,
		currentPage,
		totalPages,
		scroll,
		scrollRef,
		zoomRef: zoomCapRef,
		reloadPositionRef,
		readerRef,
	});

	// Reading progress belongs to the paper's own PDF, not to a translation
	// pane or an embedded preview of somebody else's attachment.
	usePaperReadingProgress({
		vaultPath,
		paperRelPath,
		currentPage,
		totalPages,
		enabled: !plainViewer && !translationPane && !isAttachmentPdf,
	});

	// Latest-ref wrappers: the hook's helpers close over the fresh-per-render
	// scroll scope, but the chrome consumers (outline panel, bottom bar) only
	// need a stable identity so their memo holds across page turns.
	const goToPageRef = useRef(goToPage);
	goToPageRef.current = goToPage;
	const handleGoToPage = useCallback((page: number) => {
		goToPageRef.current(page);
	}, []);
	const commitPageFieldRef = useRef(commitPageField);
	commitPageFieldRef.current = commitPageField;
	const handleCommitPageField = useCallback(() => {
		commitPageFieldRef.current();
	}, []);

	// ---- Highlights (EmbedPDF annotations) ----

	const {
		highlights,
		highlightsRef,
		highlightAnchors,
		citationLinks: nativeCitationLinks,
		createHighlights,
		updateHighlightComment,
		updateHighlightColor,
		deleteHighlightAnnotation,
		isSidecarAnnotation,
		runAnnotationBatch,
		replayAnnotationHistory,
	} = usePdfHighlights({
		annotationCap,
		docCap,
		docId,
		paperAbsPath,
		sourcePdfKey,
		vaultPath,
		paperKey,
		totalPages,
		onHighlightsChangeRef,
	});

	// ---- Persisted marks (ask threads / translates / visual traces) ----

	const {
		threads,
		threadsRef,
		setThreads,
		translates,
		translatesRef,
		protectedTranslateIdsRef,
		setTranslates,
		visualTraces,
		visualTracesRef,
		setVisualTraces,
		upsertThread,
		upsertTranslate,
		upsertVisualTrace,
	} = usePdfMarksIo({
		paperAbsPath,
		isActive,
		onAsksChangeRef,
		onVisualTracesChangeRef,
	});
	const { askPinAnchors, visibleAskThreads } = usePdfPinAnchors({
		threads,
		sourcePdfKey,
	});
	/**
	 * Marks live once per paper folder, but page overlays are per PDF file.
	 * Keep the full arrays for persistence and the paper-level annotations
	 * list; paint/pin only what was created on the opened PDF (legacy → main).
	 */
	const pdfKey = sourcePdfKey ?? MAIN_PDF_KEY;
	const visibleTranslates = useMemo(
		() => filterMarksForPdf(translates, pdfKey),
		[translates, pdfKey],
	);
	const visibleVisualTraces = useMemo(
		() => filterMarksForPdf(visualTraces, pdfKey),
		[visualTraces, pdfKey],
	);
	// The paper-level store feeds persistence and the annotations list.
	const visibleAskThreadsRef = useRef(visibleAskThreads);
	visibleAskThreadsRef.current = visibleAskThreads;
	const visibleVisualTracesRef = useRef(visibleVisualTraces);
	visibleVisualTracesRef.current = visibleVisualTraces;
	// Only pinned results keep a source tint once their card is gone; an
	// unpinned record is discarded with its card, and any leftover (crashed
	// session, card that never got placed) would paint a highlight with no
	// translation behind it.
	const tintedTranslates = useStableDerived(
		() => tintedTranslateRecords(visibleTranslates),
		translateHighlightsFingerprint(tintedTranslateRecords(visibleTranslates)),
	);
	const translateHighlightsByPage = useStableDerived(
		() => translateHighlightsByPageOf(tintedTranslates),
		translateHighlightsFingerprint(tintedTranslates),
	);
	/**
	 * Per-page 0–1 text rects from PDFium `getPageTextRects` — used to decide
	 * whether a gutter pin sits on real glyphs (translucent) vs in a free gutter.
	 */
	const {
		pageTextMap,
		loadPageText,
		pageTextRects,
		pageTextLinkMap,
		pageTextMapRef,
		selectionTextExclusionsByPage,
		ensureSelectionTextExclusions,
	} = usePdfPageText({
		engine,
		docCap,
		docId,
		totalPages,
		currentPage,
		paperTitle,
		translates: visibleTranslates,
		threads: visibleAskThreads,
		highlights,
		visualTraces: visibleVisualTraces,
	});
	/**
	 * Text links per page with native-link overlap excluded. Array identities
	 * are reused per page when that page's set did not change (the source maps
	 * churn as a whole whenever any single page loads its text geometry), so
	 * only affected pages' memoized layers re-render.
	 */
	const textLinksRef = useRef<Map<number, PdfTextLink[]> | null>(null);
	const textLinks = useMemo(() => {
		const prev = textLinksRef.current;
		const next = new Map<number, PdfTextLink[]>();
		let changed = !prev || prev.size !== pageTextLinkMap.size;
		for (const [pageIndex, links] of pageTextLinkMap) {
			const filtered = excludeOverlappingPdfTextLinks(
				links,
				nativeCitationLinks.get(pageIndex) ?? [],
			);
			const prevLinks = prev?.get(pageIndex);
			if (
				prevLinks &&
				prevLinks.length === filtered.length &&
				prevLinks.every((link, i) => link === filtered[i])
			) {
				next.set(pageIndex, prevLinks);
			} else {
				next.set(pageIndex, filtered);
				changed = true;
			}
		}
		if (!changed && prev) return prev;
		textLinksRef.current = next;
		return next;
	}, [pageTextLinkMap, nativeCitationLinks]);

	const hostRef = useRef<HTMLDivElement>(null);
	const immersiveReading = useUiStore((s) => s.immersiveReading);
	usePdfImmersivePosition(docId, hostRef, zoomCapRef);
	const { provides: syncScroll } = useScrollCapability();
	const onSyncLayoutReady = useCallback(
		(ready: () => void) => {
			return (
				syncScroll?.onLayoutReady((event) => {
					if (event.documentId === docId) ready();
				}) ?? (() => {})
			);
		},
		[syncScroll, docId],
	);
	usePdfSyncTex({
		docId,
		tabId: baseDocId,
		rootPath: texRootPath,
		pdfPath,
		scope: syncTexScope,
		cloudSyncBackward,
		isActive,
		hostRef,
		navigate: goToRegion,
		onLayoutReady: onSyncLayoutReady,
		currentPageIndex: () => {
			const metrics = syncScroll?.forDocument(docId)?.getMetrics();
			return metrics ? Math.max(0, (metrics.currentPage || 1) - 1) : null;
		},
		getPage(index) {
			const state = docCapRef.current?.getDocumentState(docId);
			const page = state?.document?.pages[index];
			return page
				? {
						size: page.size,
						rotation: (page.rotation + (state?.rotation ?? 0)) % 4,
					}
				: null;
		},
	});
	const selectionCommentEngagedRef = useRef(false);

	// ---- Text selection → floating action menu ----
	// Placed after hostRef/zoomRef: the hook anchors the menu against the page
	// element and needs both refs injected.
	const textSelection = usePdfTextSelection({
		ensureSelectionTextExclusions,
		engine,
		selectionTextExclusionsByPage,
		selectionCap,
		docCap,
		docId,
		hostRef,
		zoomRef,
		isActive,
		sideBySide: viewMode === "dual" && !translationPane,
		paperRelPath,
		paperAbsPath,
		sourcePdfKey,
		isCommentDraftActive: () => selectionCommentEngagedRef.current,
		// A double-click in element selection opens the element action card; the
		// instant word/line selection of that same gesture must not open a second
		// toolbar underneath it (#1175).
		suppressSelectionMenu: () => {
			const state = layoutElementActionStore.getState();
			if (
				state.cropGestureDocumentId &&
				layoutSentenceScope(state.cropGestureDocumentId) ===
					layoutSentenceScope(docId)
			) {
				return true;
			}
			const action = state.action;
			return (
				action != null &&
				layoutSentenceScope(action.docId) === layoutSentenceScope(docId)
			);
		},
	});
	const {
		selectionMenu,
		setSelectionMenu,
		openSentenceMenu,
		isSelecting,
		selectionStartPageIndex,
		selectionStartCharIndex,
		closeSelectionMenu,
		rePlaceSelectionMenu,
	} = textSelection;

	/**
	 * Session token of the single in-flight PDF agent run. Shared by ask and
	 * translate (either can cancel the other's run), so it stays in the parent and
	 * is injected into both clusters.
	 */
	const activeSessionRef = useRef<string | null>(null);

	/**
	 * `usePdfCards` must be declared before the ask and translate clusters (both
	 * open and hide cards), but cards also reset per-kind chrome, discard temporary
	 * translations, and cancel a replaced translate. Those edges go through refs
	 * assigned right after each hook, so card lifecycle callbacks stay stable.
	 */
	const stopTranslateSessionRef = useRef<() => void>(() => undefined);
	const discardUnpinnedTranslateOnCloseRef = useRef<(id: string) => void>(
		() => undefined,
	);
	const clearTranslateErrorRef = useRef<() => void>(() => undefined);
	const clearAskErrorRef = useRef<() => void>(() => undefined);
	const closeAskChromeRef = useRef<(threadId: string) => void>(() => undefined);
	const closeEditorRef = useRef<() => void>(() => undefined);
	const stopTranslateSession = useCallback(() => {
		stopTranslateSessionRef.current();
	}, []);

	/** Per-kind chrome reset when a card is opened. */
	const resetChromeForOpenedCard = useCallback((card: ActiveSelectionCard) => {
		if (card.kind === "ask") clearAskErrorRef.current();
		if (card.kind === "translate") clearTranslateErrorRef.current();
	}, []);

	/** Per-kind chrome reset when the open card is dismissed. */
	const resetChromeForClosedCard = useCallback(
		(card: ActiveSelectionCard | null) => {
			if (card?.kind === "ask") closeAskChromeRef.current(card.id);
			if (card?.kind === "translate") {
				clearTranslateErrorRef.current();
				discardUnpinnedTranslateOnCloseRef.current(card.id);
			}
			closeEditorRef.current();
		},
		[],
	);

	const cards = usePdfCards({
		hostRef,
		pageTextMapRef,
		threadsRef: visibleAskThreadsRef,
		translatesRef,
		visualTracesRef,
		onCardOpen: resetChromeForOpenedCard,
		onCardClose: resetChromeForClosedCard,
		stopTranslateSession,
	});
	const {
		activeCard,
		activeCardRef,
		cardScreen,
		setActiveCard,
		setCardScreen,
		openCard,
		hideActiveCard,
		syncActiveCardPosition,
		markCardHoverEnter,
		scheduleHoverHide,
	} = cards;

	// ---- Selection → 翻译 (ephemeral card + marks/<id>.json) ----

	const {
		translateStreaming,
		translateError,
		translateSelection,
		toggleTranslatePin,
		discardUnpinnedTranslateOnClose,
		openTranslateSettings,
		clearTranslateError,
		stopTranslateSession: stopTranslateSessionImpl,
	} = usePdfSelectionTranslate({
		docId,
		selection: textSelection,
		autoTranslate: autoTranslateSelection && !plainViewer,
		cards,
		paperAbsPath,
		paperRelPath,
		sourcePdfKey,
		vaultPath,
		onOpenSettings,
		translatesRef,
		protectedTranslateIdsRef,
		setTranslates,
		upsertTranslate,
		activeSessionRef,
	});
	stopTranslateSessionRef.current = stopTranslateSessionImpl;
	discardUnpinnedTranslateOnCloseRef.current = discardUnpinnedTranslateOnClose;
	clearTranslateErrorRef.current = clearTranslateError;

	// ---- Ask threads (AI Q&A on a selection, marks/<id>.json) ----

	const {
		streaming,
		askError,
		askStatus,
		openThread,
		startFromAnchor,
		sendAskQuestion,
		resendAskQuestion,
		hideAskThread,
		deleteAskThread,
		stopAskStreaming,
		clearAskError,
		closeAskChrome,
	} = usePdfAskThreads({
		paperAbsPath,
		paperRelPath,
		sourcePdfKey,
		vaultPath,
		captureRegion,
		threadsRef,
		setThreads,
		upsertThread,
		openCard,
		activeCardRef,
		setActiveCard,
		setCardScreen,
		activeSessionRef,
	});
	clearAskErrorRef.current = clearAskError;
	closeAskChromeRef.current = closeAskChrome;

	const { outline, outlineReady } = usePdfOutline({
		bookmarkCap,
		docId,
		totalPages,
		paperAbsPath: layoutPaperAbsPath,
		paperRelPath: layoutPaperRelPath,
	});

	const bookmarkEditor = usePdfBookmarkEditor({
		path: isRemotePaper ? null : pdfPath,
		bytes: sourceBytes,
		outline,
		ready: outlineReady,
	});

	// Outline / references / figures own one left rail. The slot key is the PDF
	// path (embed id for loose PDFs), so the viewer remount caused by a bookmark
	// write keeps the panel the reader had open.
	const { activePanel, openPanel, togglePanel, closePanel } = usePdfLeftPanels(
		pdfPath ?? docId,
	);
	const showOutline = activePanel === "outline";

	const { bookmarkedPages, handleBookmarkPage } =
		usePageBookmarks(bookmarkEditor);

	// ---- In-text citation / internal PDF links ----

	// Origin stack behind the "jump back" chip (#505).
	const {
		backTarget: jumpBackTarget,
		captureJumpOrigin,
		commitJumpOrigin,
		goBack: goBackToJumpOrigin,
	} = usePdfJumpBack({ docId });

	const pageTextRectsRef = useRef(pageTextRects);
	pageTextRectsRef.current = pageTextRects;
	const getPageCitationDestPointsRef = useRef<
		((pageIndex: number) => readonly JumpDestPoint[]) | null
	>(null);

	const flashJumpTarget = usePdfJumpFlash({
		docId,
		hostRef,
		docCapRef,
		engineRef,
		pageTextRectsRef,
		getPageCitationDestPointsRef,
	});

	const {
		citationLinks,
		pageOrigins,
		getPageCitationDestPoints,
		handleCitationLinkActivate,
		handleLinkHover,
		handleLinkUrlHover,
		citationPreview,
		markCitationHoverEnter,
		scheduleCitationHide,
		citationImportMenu,
		crossrefPreview,
		markCrossrefHoverEnter,
		scheduleCrossrefHide,
		linkUrlTip,
		markLinkUrlHoverEnter,
		scheduleLinkUrlHide,
	} = usePdfLinkPreviews({
		pageTextRects,
		nativeCitationLinks,
		engineRef,
		docCapRef,
		docId,
		annotationCap,
		hostRef,
		zoomRef,
		vaultPath,
		paperPath: paperRelPath,
		paperAbsPath,
		sourceBytes,
		isRemotePaper,
		importIdentifier,
		suppression: activeCard || selectionMenu || isSelecting ? "dismiss" : null,
		supplementImageUrl: supplementFigureUrl,
		onBeforeInternalJump: captureJumpOrigin,
		onInternalJump: (target) => {
			commitJumpOrigin();
			flashJumpTarget(target);
		},
	});
	getPageCitationDestPointsRef.current = getPageCitationDestPoints;

	// Fingerprint computed only when `visibleTranslates` changes identity: streamed
	// chunks replace the array, but hover / page turns re-render the viewer
	// without touching it, so the eager stringify ran for nothing.
	const pinnedTranslatesFingerprint = useMemo(
		() =>
			JSON.stringify(
				visibleTranslates
					.filter((record) => record.pinned)
					.map((record) => [
						record.id,
						record.page,
						record.rects,
						record.quote || record.result || "",
					]),
			),
		[visibleTranslates],
	);
	const pinnedTranslates = useStableDerived(
		() => visibleTranslates.filter((record) => record.pinned),
		pinnedTranslatesFingerprint,
	);

	/**
	 * Gutter pins per page (1-based). Built once per mark/text change: pin
	 * placement walks the page's whole text-rect list, so doing it inside
	 * renderPage cost that walk for every mounted page on every scroll frame.
	 */
	const commentPins = commentDisplay === "gutter";
	const { pinsByPage, commentsByPage: commentsByPageBase } = useMemo(
		() =>
			buildMarksIndex({
				highlights,
				highlightAnchors,
				askPinAnchors,
				translates: pinnedTranslates,
				visualTraces: visibleVisualTraces,
				pageTextMap,
				paperTitle,
				commentPins,
			}),
		[
			highlights,
			highlightAnchors,
			askPinAnchors,
			pinnedTranslates,
			visibleVisualTraces,
			pageTextMap,
			paperTitle,
			commentPins,
		],
	);

	const {
		activeThread,
		activeTranslate,
		activeVisualTrace,
		activeAskAnchor,
		activeTranslateAnchor,
	} = usePdfActiveAnchors({
		activeCard,
		threads: visibleAskThreads,
		translates: visibleTranslates,
		visualTraces: visibleVisualTraces,
	});

	// ---- Layout analysis ----
	const {
		layoutOverlayVisible,
		layoutRawRegions,
		layoutDocRegions,
		selectableRegionsByPage,
		figureCopyRegionsByPage,
		layoutIndex,
		handleEnsureLayoutImages,
		rawRegionsByPage,
		startLayoutAnalysisRef,
		layoutTaskRef,
		handleAnalyzeLayout,
		handleJumpToLayoutRegion,
		handleRenderLayoutThumb,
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
	} = usePdfLayoutCluster({
		docId,
		deferPdf: readerEnabled,
		translationPane,
		totalPages,
		isActive,
		paperAbsPath: layoutPaperAbsPath,
		paperRelPath: layoutPaperRelPath,
		paperKey: layoutPaperKey,
		vaultPath,
		pdfBytes: pdfCacheBytes ?? sourceBytes,
		layoutCap,
		layoutCapRef,
		docCap,
		docCapRef,
		engineRef,
		scrollRef,
		isRemotePaper,
		plainViewer,
	});

	const [elementHint, setElementHint] = useState<HTMLDivElement | null>(null);
	const { elementSelecting, toggleElementSelection } = usePdfElementSelection({
		docId,
		engine,
		docCapRef,
		hostRef,
		interactionCap,
		selectionCap,
		plainViewer,
		isRemotePaper,
		isSelecting,
		readingSentenceLayer,
		pdfSentenceHover,
		layoutRawRegions,
		layoutTranslateItemsByPage,
		closeSelectionMenu,
		openSentenceMenu,
	});

	const reflowDisplayDocument = useReflowDisplayDocument(
		docCap,
		reflowOutput,
		docId,
	);
	const translationShown =
		showTranslatedPages && layoutTranslatePageStateByPage.size > 0;
	const searchDocumentId = pickPdfSearchDocumentId({
		sourceDocumentId: docId,
		translatedDocumentId: reflowDisplayDocument?.id,
		translationVisible: translationShown,
	});
	const { state: searchState, provides: search } = useSearch(searchDocumentId);
	const searchScale = searchDocumentId === docId ? undefined : zoomLevel;

	const {
		findOpen,
		findQuery,
		setFindQuery,
		findInputRef,
		findTotal,
		findActiveIndex,
		findNext,
		findPrev,
		closeFind,
	} = usePdfFind({
		hostRef,
		search: readerEnabled ? null : search,
		searchState,
		scroll: readerEnabled ? null : scroll,
		paperPath: paperRelPath,
		filePath: pdfPath,
		// Reflowed reader text is real DOM; canvas selections never reach
		// `window.getSelection()`, so fall back to the settled quote.
		getSeed: () =>
			(readerEnabled ? readerFindText(hostRef.current) : null) ??
			domSelectionSeed(hostRef.current) ??
			selectionMenu?.copyText ??
			selectionMenu?.anchor.quote ??
			null,
	});

	// Same latest-ref pattern as navigation: findNext / findPrev / closeFind
	// are re-created per render but the find bar only needs stable identities.
	const findNextRef = useRef(findNext);
	findNextRef.current = findNext;
	const handleFindNext = useCallback(() => {
		if (readerRef.current) readerRef.current.find(1);
		else findNextRef.current();
	}, [readerRef]);
	const findPrevRef = useRef(findPrev);
	findPrevRef.current = findPrev;
	const handleFindPrev = useCallback(() => {
		if (readerRef.current) readerRef.current.find(-1);
		else findPrevRef.current();
	}, [readerRef]);
	const closeFindRef = useRef(closeFind);
	closeFindRef.current = closeFind;
	const handleCloseFind = useCallback(() => {
		closeFindRef.current();
	}, []);

	usePdfTranslationSelection({
		enabled:
			showTranslatedPages &&
			layoutTranslateActive &&
			!translationOnly &&
			!plainViewer,
		hostRef,
		zoomRef,
		engineRef,
		docCapRef,
		docId,
		itemsByPage: layoutTranslateItemsByPage,
		selectionMenu,
		setSelectionMenu,
		closeSelectionMenu,
		paperRelPath,
		paperAbsPath,
		sourcePdfKey,
		sentenceSelection: pdfSentenceHover,
	});

	const {
		stopLayoutTranslateWithTypeset,
		handleSelectViewMode,
		showReaderOriginal,
		handleToggleTranslationView,
		handleTogglePageTranslate,
	} = usePdfReadingViewSync({
		state: readingViewState,
		baseDocId,
		paperAbsPath: translationPaneTarget,
		paperKey: layoutPaperKey,
		isActive,
		translationPane,
		translationOnly,
		plainViewer,
		isRemotePaper,
		goToPage,
		goToRegion,
		layoutRawRegions,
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
	});

	const { smartHighlightBusy, handleSmartHighlight } = usePdfSmartHighlights({
		vaultPath,
		paperRelPath,
		createHighlights,
		t,
	});

	// ---- Visual marks ----

	const {
		saveVisualNote,
		updateVisualComment,
		handleVisualAddToChatById,
		deleteVisualTraceById,
	} = usePdfVisualMarks({
		docId,
		paperAbsPath,
		paperRelPath,
		sourcePdfKey,
		visualTracesRef,
		setVisualTraces,
		upsertVisualTrace,
	});

	const anchorYForHighlight = useCallback(
		(id: string) => highlightAnchors.get(id)?.y ?? 0,
		[highlightAnchors],
	);

	const {
		railEdit,
		beginRailEdit,
		openEditorForAnnotation,
		closeRailEdit,
		saveRailEdit,
		deleteRailComment,
	} = usePdfNoteEditor({
		docId,
		annotationCap,
		anchorYForHighlight,
		rectsForHighlight: useCallback(
			(id: string) => {
				const rect = highlightAnchors.get(id);
				return rect ? [rect] : [];
			},
			[highlightAnchors],
		),
		updateHighlightComment,
		deleteHighlightAnnotation,
		isSidecarAnnotation,
		updateVisualComment,
		deleteVisualTraceById,
	});
	closeEditorRef.current = () => {
		closeRailEdit();
	};

	const {
		handleHighlight,
		handleCommitSelectionNote,
		handleMenuAsk,
		handleMenuAddToChat,
		handleMenuTranslate,
		handleMenuCopy,
	} = usePdfSelectionActions({
		runAnnotationBatch,
		selectionMenu,
		closeSelectionMenu,
		createHighlights,
		updateHighlightComment,
		docId,
		startFromAnchor,
		translateSelection,
		paperRelPath,
		paperAbsPath,
		sourcePdfKey,
		captureRegion,
		pageGeometry,
		readText,
	});

	const {
		hoveredCommentId,
		setHoveredCommentId,
		hoveredCommentPage,
		railLanding,
		selectionCommentDraft,
		commentsByPage,
		hasCommentsOnPage,
		beginSelectionComment,
		handleMenuNote,
		handleSelectionCommentActiveChange,
		handleDismissSelectionComment,
		handleCommitSelectionComment,
		handleCopyCommentLink,
		handleCopyCommentEmbed,
		handleAddCommentToChat,
	} = usePdfCommentRail({
		isRemotePaper,
		plainViewer,
		commentDisplay,
		commentWikiTarget,
		paperRelPath,
		paperAbsPath,
		sourcePdfKey,
		selectionMenu,
		closeSelectionMenu,
		selectionCommentEngagedRef,
		pageTextMapRef,
		commentsByPageBase,
		railEdit,
		captureRegion,
		saveVisualNote,
		handleCommitSelectionNote,
		handleVisualAddToChatById,
	});

	const {
		handleOpenPin,
		handleEditHighlightAnnotation,
		handleDeleteHighlightAnnotation,
		handleChangeHighlightColor,
	} = usePdfMarkActions({
		activeCardRef,
		threadsRef: visibleAskThreadsRef,
		visualTracesRef,
		upsertThread,
		openThread,
		openCard,
		translateSelection,
		openEditorForAnnotation,
		beginRailEdit,
		previewComment: setHoveredCommentId,
		annotationCap,
		docId,
		deleteHighlightAnnotation,
		updateHighlightColor,
	});

	// ---- In-PDF highlight selection menu ----

	const rePlaceFloatingOnScroll = useCallback(() => {
		syncActiveCardPosition();
		rePlaceSelectionMenu();
	}, [syncActiveCardPosition, rePlaceSelectionMenu]);

	// Boolean only — do not depend on selectionMenu.screen or re-place loops.
	const selectionMenuOpen = selectionMenu != null;

	// Update page-anchored cards and the selection toolbar on scroll and zoom.
	// Use scrollReady (boolean)
	// — not `scroll` — because EmbedPDF returns a new scope object every render;
	// depending on it re-fired this effect → setCardScreen → re-render →
	// Maximum update depth when a modal card was open.
	// Native wheel scroll is handled by ActiveCardScrollSync (viewport element).
	// biome-ignore lint/correctness/useExhaustiveDependencies: scrollReady/zoomLevel are intentional re-place triggers
	useEffect(() => {
		if (readerEnabled || (!activeCard && !selectionMenuOpen)) return;
		rePlaceFloatingOnScroll();
		let raf: number | null = null;
		const rePlace = () => {
			if (raf != null) return;
			raf = requestAnimationFrame(() => {
				raf = null;
				rePlaceFloatingOnScroll();
			});
		};
		const scrollScope = scrollRef.current;
		const offPlugin = scrollScope?.onScroll(rePlace) ?? (() => undefined);
		return () => {
			if (raf != null) cancelAnimationFrame(raf);
			offPlugin();
		};
	}, [
		activeCard,
		readerEnabled,
		selectionMenuOpen,
		scrollReady,
		zoomLevel,
		rePlaceFloatingOnScroll,
	]);

	usePdfViewerHandle({
		readerRef,
		docId,
		goToRegion,
		paperAbsPath,
		defaultExportName,
		onHandle,
		annotationCap,
		scrollRef,
		engineRef,
		docCapRef,
		highlightsRef,
		visibleAskThreadsRef,
		visualTracesRef: visibleVisualTracesRef,
		setThreads,
		layoutTaskRef,
		startLayoutAnalysisRef,
		openEditorForAnnotation,
		openThread,
		deleteVisualTraceById,
		deleteHighlightAnnotation,
		isSidecarAnnotation,
		toggleElementSelection,
		// ⌥A toggles 原文 / 译文; 对照 is entered from the toolbar switch.
		toggleLayoutTranslate: handleToggleTranslationView,
	});

	const {
		quotesByPage: highlightQuotesByPage,
		translatedByPage: translatedHighlightsByPage,
	} = useMemo(() => partitionHighlightPaint(highlights), [highlights]);

	const sentenceRectsByItemId = useSentenceGlyphRects({
		engine,
		docCapRef,
		docId,
		itemsByPage: layoutTranslateItemsByPage,
		highlightQuotesByPage,
	});
	useEffect(() => {
		if (translationPane) return;
		return () => clearTranslatedLinkSource(baseDocId);
	}, [translationPane, baseDocId]);

	const { inkByKey: linkInkByKey, runsByPage: glyphRunsByPage } = usePdfLinkInk(
		{
			engine,
			docCapRef,
			docId,
			itemsByPage: layoutTranslateItemsByPage,
			citationLinks,
			textLinks,
			scrollRef,
			scrollReady,
		},
	);
	useEffect(() => {
		if (translationPane) return;
		publishTranslatedLinkSource(baseDocId, {
			citationLinks,
			textLinks,
			pageOrigins,
			inkByKey: linkInkByKey,
			glyphRunsByPage,
		});
	}, [
		translationPane,
		baseDocId,
		citationLinks,
		textLinks,
		pageOrigins,
		linkInkByKey,
		glyphRunsByPage,
	]);

	// A translate card that was never placed (retry budget exhausted) must not
	// keep painting its source tint: the highlight belongs to a visible card.
	const translateCardPlaced = cardScreen != null;
	const pageMarks = useMemo<PdfPageMarksSlice>(
		() => ({
			activeAskAnchor,
			activeTranslateAnchor: translateCardPlaced ? activeTranslateAnchor : null,
			activeVisualTrace,
			visualTraces: visibleVisualTraces,
			focusedLayoutRegion,
			focusedLayoutFlash,
			focusedLayoutFlashToken,
			focusedLayoutFlashOut,
			persistentRegion: embeddedTarget?.region,
			pinsByPage,
			commentsByPage,
			editingCommentId: railEdit?.id ?? null,
			commentWikiTarget,
			citationLinks,
			textLinks,
			activeCardId: activeCard?.id ?? null,
			// hoveredCommentId deliberately not bundled: it is passed as a
			// per-page gated prop in renderPage so a comment hover re-renders
			// only the owning page, not every page sharing this bundle.
			selectionCommentDraft,
			translateHighlightsByPage,
			highlightQuotesByPage,
			translatedHighlightsByPage,
		}),
		[
			activeAskAnchor,
			activeTranslateAnchor,
			activeVisualTrace,
			visibleVisualTraces,
			focusedLayoutRegion,
			focusedLayoutFlash,
			focusedLayoutFlashToken,
			focusedLayoutFlashOut,
			embeddedTarget,
			pinsByPage,
			commentsByPage,
			railEdit?.id,
			commentWikiTarget,
			citationLinks,
			textLinks,
			activeCard?.id,
			translateCardPlaced,
			selectionCommentDraft,
			translateHighlightsByPage,
			highlightQuotesByPage,
			translatedHighlightsByPage,
		],
	);

	const selectionInsertionRegions = useMemo(
		() =>
			[...(layoutRawRegions ?? []), ...(layoutDocRegions ?? [])].filter(
				isSelectionInsertionRegion,
			),
		[layoutRawRegions, layoutDocRegions],
	);
	const layoutMarkdownByRegionId = useMemo(
		() =>
			buildLayoutRegionMarkdownMap({
				paperRelPath: layoutPaperRelPath,
				regions: layoutDocRegions ?? [],
				layoutIndex,
				fallbackAlt: (item, sectionIndex) => {
					if (item.kind === "table") {
						return t("figures.tableItem", { n: sectionIndex });
					}
					if (item.kind === "algorithm") {
						return t("figures.algorithmItem", { n: sectionIndex });
					}
					if (item.kind === "formula") {
						return t("figures.formulaItem", { n: sectionIndex });
					}
					if (item.kind === "chart") {
						return t("figures.chartItem", { n: sectionIndex });
					}
					return t("figures.figureItem", { n: sectionIndex });
				},
			}),
		[layoutPaperRelPath, layoutDocRegions, layoutIndex, t],
	);
	const pageLayout = useMemo<PdfPageLayoutSlice>(
		() => ({
			selectionInsertionRegions,
			selectionStartPageIndex,
			selectionStartCharIndex,
			selectionTextExclusionsByPage,
			selectableRegionsByPage,
			figureCopyRegionsByPage,
			layoutMarkdownByRegionId,
			onEnsureLayoutImages: handleEnsureLayoutImages,
			rawRegionsByPage,
			layoutOverlayVisible,
			layoutTranslateItemsByPage: showTranslatedPages
				? layoutTranslateItemsByPage
				: new Map(),
			layoutTranslatePageStateByPage: showTranslatedPages
				? layoutTranslatePageStateByPage
				: new Map(),
			sentenceRectsByItemId,
			linkInkByKey,
			glyphRunsByPage,
		}),
		[
			selectableRegionsByPage,
			figureCopyRegionsByPage,
			layoutMarkdownByRegionId,
			handleEnsureLayoutImages,
			rawRegionsByPage,
			selectionTextExclusionsByPage,
			selectionInsertionRegions,
			layoutOverlayVisible,
			selectionStartPageIndex,
			selectionStartCharIndex,
			layoutTranslateItemsByPage,
			layoutTranslatePageStateByPage,
			showTranslatedPages,
			sentenceRectsByItemId,
			linkInkByKey,
			glyphRunsByPage,
		],
	);

	const pageMode = useMemo<PdfPageModeSlice>(
		() => ({
			elementSelecting,
			insetCommentCards,
			commentDisplay,
			translationOnly,
			plainViewer,
			sentencePairing: readingSentenceLayer,
			sentenceHover: pdfSentenceHover,
		}),
		[
			elementSelecting,
			translationOnly,
			plainViewer,
			insetCommentCards,
			commentDisplay,
			readingSentenceLayer,
			pdfSentenceHover,
		],
	);

	const pageHandlers = useMemo<PdfPageHandlers>(
		() => ({
			onOpenPin: handleOpenPin,
			onCardHoverEnter: markCardHoverEnter,
			onCardHoverLeave: scheduleHoverHide,
			onCitationActivate: handleCitationLinkActivate,
			onTextLinkActivate: openWebLink,
			onCitationHover: handleLinkHover,
			onLinkUrlHover: handleLinkUrlHover,
			onTogglePageLayoutTranslate: handleTogglePageTranslate,
			onRetryPageLayoutTranslate: retryPageLayoutTranslate,
			onDeleteHighlightAnnotation: handleDeleteHighlightAnnotation,
			onEditHighlightAnnotation: handleEditHighlightAnnotation,
			onChangeHighlightColor: handleChangeHighlightColor,
			isSidecarAnnotation,
			onOpenComment: (comment) => beginRailEdit(railEditFromComment(comment)),
			onSaveComment: saveRailEdit,
			onCancelComment: closeRailEdit,
			onDeleteComment: deleteRailComment,
			onCopyCommentLink: handleCopyCommentLink,
			onCopyCommentEmbed: handleCopyCommentEmbed,
			onAddCommentToChat: handleAddCommentToChat,
			onHoverComment: (comment) => setHoveredCommentId(comment.id),
			onLeaveComment: () => setHoveredCommentId(null),
			onLeavePin: (pin) => {
				// A note pin previews a comment card on top of the shared
				// hover surface, which every pin releases the same way.
				if (pin.kind === "annotate") setHoveredCommentId(null);
				scheduleHoverHide();
			},
			onCommitSelectionComment: handleCommitSelectionComment,
			onSelectionCommentActiveChange: handleSelectionCommentActiveChange,
			onDismissSelectionComment: handleDismissSelectionComment,
		}),
		[
			handleOpenPin,
			markCardHoverEnter,
			scheduleHoverHide,
			handleCitationLinkActivate,
			handleLinkHover,
			handleLinkUrlHover,
			handleTogglePageTranslate,
			retryPageLayoutTranslate,
			handleDeleteHighlightAnnotation,
			handleEditHighlightAnnotation,
			handleChangeHighlightColor,
			isSidecarAnnotation,
			beginRailEdit,
			saveRailEdit,
			closeRailEdit,
			deleteRailComment,
			handleCopyCommentLink,
			handleCopyCommentEmbed,
			handleAddCommentToChat,
			handleCommitSelectionComment,
			handleSelectionCommentActiveChange,
			handleDismissSelectionComment,
			setHoveredCommentId,
		],
	);

	/**
	 * Page renderer for the Scroller. The layer stack is a memo component so a
	 * scroller-layout-only re-render (which calls this for every mounted page)
	 * can bail out instead of rebuilding ten page subtrees.
	 */
	const renderPage = useCallback(
		({ pageIndex, width, height, rotatedWidth, rotatedHeight }: PageLayout) => (
			<PdfPageLayers
				bookmarkSaving={Boolean(bookmarkEditor.draft?.saving)}
				onBookmarkPage={bookmarkEditor.canEdit ? handleBookmarkPage : undefined}
				pageBookmarked={bookmarkedPages.has(pageIndex)}
				annotationSource={paperRelPath ?? paperAbsPath ?? undefined}
				docId={docId}
				pageIndex={pageIndex}
				reflowDocumentId={reflowDisplayDocument?.id}
				reflowDocumentVersion={reflowDisplayDocument?.version}
				searchDocumentId={searchDocumentId}
				searchScale={searchScale}
				width={rotatedWidth || width}
				height={rotatedHeight || height}
				tone={pdfTone}
				zoomRef={zoomRef}
				annotationCap={annotationCap}
				marks={pageMarks}
				// Gated to the page owning the hovered comment: other pages
				// keep null and their memo holds on hover.
				hoveredCommentId={
					hoveredCommentPage === pageIndex + 1 ? hoveredCommentId : null
				}
				layout={pageLayout}
				mode={pageMode}
				handlers={pageHandlers}
			/>
		),
		[
			docId,
			paperRelPath,
			paperAbsPath,
			searchDocumentId,
			searchScale,
			pdfTone,
			zoomRef,
			annotationCap,
			pageMarks,
			hoveredCommentPage,
			hoveredCommentId,
			pageLayout,
			pageMode,
			pageHandlers,
			bookmarkEditor.canEdit,
			bookmarkEditor.draft?.saving,
			handleBookmarkPage,
			bookmarkedPages,
			reflowDisplayDocument,
		],
	);

	// ---- Left toolbar auto show/hide (#400); right toolbar stays pinned ----
	const leftChromeVisible = usePdfChromeVisibility({
		hostRef,
		scrollRef,
		scrollReady,
		sticky: activePanel !== null || findOpen,
	});

	const {
		immersiveChrome,
		canBookmark,
		bookmarkSelection,
		cardSelectionMenu,
		cardCitationPreview,
		cardCrossrefPreview,
		cardLinkUrlTip,
		cardAsk,
		cardTranslate,
		cardVisual,
		handleZoomSliderChange,
		exitImmersiveReading,
		handleFitWidth,
	} = usePdfViewerOverlays({
		hostRef,
		zoomCapRef,
		immersiveReading,
		pdfScrollStrategy,
		isRemotePaper,
		plainViewer,
		vaultPath,
		paperRelPath,
		paperAbsPath,
		paperTitle,
		paperLink,
		contributionPaperId: paperMeta?.id?.trim() || undefined,
		bookmarkEditor,
		showOutline,
		openPanel,
		selectionMenu,
		closeSelectionMenu,
		handleHighlight,
		handleMenuNote,
		handleMenuAsk,
		handleMenuAddToChat,
		handleMenuTranslate,
		handleMenuCopy,
		citationPreview,
		citationImportMenu,
		markCitationHoverEnter,
		scheduleCitationHide,
		crossrefPreview,
		markCrossrefHoverEnter,
		scheduleCrossrefHide,
		linkUrlTip,
		markLinkUrlHoverEnter,
		scheduleLinkUrlHide,
		activeThread,
		streaming,
		askError,
		askStatus,
		sendAskQuestion,
		resendAskQuestion,
		hideAskThread,
		deleteAskThread,
		stopAskStreaming,
		activeTranslate,
		translateStreaming,
		translateError,
		openTranslateSettings,
		toggleTranslatePin,
		translateSelection,
		activeVisualTrace,
		deleteVisualTraceById,
		hideActiveCard,
	});

	// A thumbnail jumps to its page and closes the rail: the panel overlays the
	// reading surface, so leaving it open would cover the figure just jumped to.
	const handleFiguresJump = useCallback(
		(region: PdfLayoutRegion) => {
			if (readerRef.current)
				readerRef.current.navigate({ page: region.pageIndex + 1, region });
			else handleJumpToLayoutRegion(region);
			closePanel();
		},
		[handleJumpToLayoutRegion, closePanel, readerRef],
	);

	return (
		<div
			ref={hostRef}
			data-pdf-root
			data-sentence-hover={pdfSentenceHover ? undefined : "off"}
			className="content-arrive relative flex h-full min-h-0 w-full select-none flex-col"
		>
			{!translationOnly &&
				!immersiveReading &&
				!renderReadingControls &&
				syncTexScope !== "writing" && (
					<PdfLeftToolbar
						reviewPath={pdfPath}
						canEditBookmarks={bookmarkEditor.canEdit}
						outline={outline}
						activePanel={activePanel}
						onTogglePanel={togglePanel}
						paperPath={paperRelPath}
						visible={leftChromeVisible}
						isRemotePaper={isRemotePaper}
						plainViewer={plainViewer}
					/>
				)}
			{!translationOnly && !immersiveReading && jumpBackTarget && (
				<PdfJumpBackChip onGoBack={goBackToJumpOrigin} />
			)}
			{!translationOnly && (
				<PdfFindBar
					open={findOpen}
					inputRef={findInputRef}
					query={findQuery}
					onQueryChange={setFindQuery}
					total={
						readerEnabled ? (findQuery.trim() ? matches.total : 0) : findTotal
					}
					activeResultIndex={
						readerEnabled
							? findQuery.trim()
								? matches.index
								: -1
							: findActiveIndex
					}
					onFindNext={handleFindNext}
					onFindPrev={handleFindPrev}
					onClose={handleCloseFind}
				/>
			)}
			{!translationOnly && !plainViewer && !immersiveReading && (
				<PdfToolbar
					onExportTranslatedPdf={reflowReady ? exportTranslatedPdf : undefined}
					engine={engine}
					layoutTranslateRunning={layoutTranslateRunning}
					layoutTranslateRetranslating={layoutTranslateRetranslating}
					onRetranslateWithCurrent={retranslateWithCurrent}
					layoutTranslatePreparing={layoutTranslatePreparing}
					layoutTranslateWaiting={layoutTranslateWaiting}
					layoutTranslateQueued={layoutTranslateQueued}
					viewMode={viewMode}
					onSelectViewMode={handleSelectViewMode}
					canCompare={Boolean(documentSurface && translationPaneTarget)}
					layoutTranslatePartial={layoutTranslatePartial}
					onRetryReflow={retryReflow}
					layoutTranslateProgress={layoutTranslateProgress}
					layoutTranslatePageCounts={layoutTranslatePageCounts}
					onToggleLayoutTranslate={stopLayoutTranslateWithTypeset}
					isRemotePaper={isRemotePaper}
					onImportToLibrary={handleImportToLibrary}
					importBusy={importBusy}
					smartHighlightBusy={smartHighlightBusy}
					onSmartHighlight={
						smartHighlightEnabled ? handleSmartHighlight : undefined
					}
				/>
			)}

			{/* Keep EmbedPDF's layout and navigation owner alive without painting
			    fixed-size pages underneath the continuous reading surface. */}
			<DockviewViewport
				documentId={docId}
				hostRef={hostRef}
				className={cn("min-h-0 min-w-0 flex-1", readerEnabled && "invisible")}
				inert={readerEnabled}
				onClickCapture={(event) => {
					const target = event.target;
					// Observe the reading surface without swallowing its click. A
					// click on the pages dismisses whichever left rail is open (same
					// for outline / references / figures); portaled menus, cards and
					// page controls keep their own interaction unchanged.
					if (
						activePanel &&
						target instanceof Element &&
						event.currentTarget.contains(target) &&
						!target.closest("[data-pdf-chrome]")
					)
						closePanel();
				}}
			>
				{!readerEnabled && (
					<>
						<WheelZoomHandler docId={docId} />
						<KeyboardScrollHandler
							documentId={docId}
							active={isActive}
							hostRef={hostRef}
						/>

						<PanDragHandler
							active={isActive}
							hostRef={hostRef}
							allowLeftDrag={!translationOnly}
							onClickWithoutDrag={(target, point) =>
								reportLayoutSourcePeekPress(docId, target, point)
							}
							onMiddlePress={
								viewMode === "translated"
									? (target, point) =>
											reportLayoutSourcePeekHoldStart(docId, target, point)
									: undefined
							}
							onMiddleRelease={
								viewMode === "translated"
									? () => reportLayoutSourcePeekHoldEnd()
									: undefined
							}
						/>
						{!translationOnly &&
						!plainViewer &&
						!immersiveReading &&
						commentDisplay === "rail" ? (
							<RailPeek
								hostRef={hostRef}
								railWidth={COMMENT_RAIL_WIDTH_PX}
								hasCommentsOnPage={hasCommentsOnPage}
								hoveredCommentId={hoveredCommentId}
								// A confirmed note reveals the rail once its card exists: the
								// highlight lands in the same batch, a visual crop a moment later.
								revealPage={
									(railLanding && hasCommentsOnPage(railLanding.page)
										? railLanding.page
										: null) ?? (railEdit ? railEdit.pageIndex + 1 : null)
								}
								holdOpen={Boolean(railEdit || railLanding)}
							/>
						) : null}
						<ActiveCardScrollSync
							active={Boolean(activeCard) || Boolean(selectionMenu)}
							onScroll={rePlaceFloatingOnScroll}
						/>
					</>
				)}
				{/* Ctrl+wheel and trackpad pinch are handled by WheelZoomHandler (WebKit
				    pinch arrives as GestureEvents, not ctrl+wheel); EmbedPDF's built-in
				    wheel zoom is disabled because its per-tick scale factor collapses
				    the zoom on a single mouse notch, and its enablePinch only covers
				    touch devices. */}
				<ZoomGestureWrapper documentId={docId} enableWheel={false}>
					<GlobalPointerProvider documentId={docId}>
						<PdfScroller
							documentId={docId}
							renderPage={readerEnabled ? () => null : renderPage}
						/>
					</GlobalPointerProvider>
				</ZoomGestureWrapper>
			</DockviewViewport>
			<PdfHistoryKeyHandler
				active={isActive}
				hostRef={hostRef}
				onReplay={replayAnnotationHistory}
			/>
			{readerDocument && engine && (
				<BilingualReader
					docId={docId}
					paperAbsPath={layoutPaperAbsPath}
					paperRelPath={layoutPaperRelPath}
					layoutPending={
						layoutTranslateWaiting ||
						layoutTranslateQueued ||
						layoutTranslateRunning ||
						layoutTranslatePreparing
					}
					selection={{
						enabled: isActive,
						docId,
						docCapRef,
						engineRef,
						itemsByPage: layoutTranslateItemsByPage,
						setSelectionMenu,
						closeSelectionMenu,
						sentenceHover: pdfSentenceHover,
					}}
					actions={{
						marks: highlights,
						draft: selectionCommentDraft,
						closeDraft: handleDismissSelectionComment,
						saveDraft: handleCommitSelectionComment,
						update: updateHighlightComment,
						remove: handleDeleteHighlightAnnotation,
						recolor: handleChangeHighlightColor,
						editable: isSidecarAnnotation,
					}}
					key={docId}
					ref={readerRef}
					document={readerDocument}
					engine={engine}
					initialPage={pdfPage}
					onPage={setReaderPage}
					position={readerPosition}
					onOriginal={showReaderOriginal}
					tone={pdfTone}
					scale={readerScale}
					raw={layoutRawRegions}
					merged={layoutDocRegions}
					items={layoutTranslateItemsByPage}
					runs={pageTextRects}
					loadPageText={loadPageText}
					query={findQuery}
					onMatches={setMatches}
					onDismissPanel={closePanel}
				/>
			)}

			{!readerEnabled &&
			!translationOnly &&
			!immersiveReading &&
			elementSelecting ? (
				<LayoutElementActions
					elementHint={elementHint}
					docId={docId}
					docCap={docCap}
					paperRelPath={paperRelPath}
					paperAbsPath={paperAbsPath}
					sourcePdfKey={sourcePdfKey}
					captureRegion={captureRegion}
					onHighlight={(pages, color, quote, shape, translatedPages) =>
						createHighlights(pages, color, quote, translatedPages, shape)
					}
					onNote={beginSelectionComment}
					onAsk={startFromAnchor}
					onBookmark={canBookmark ? bookmarkSelection : undefined}
					translateSelection={translateSelection}
				/>
			) : null}

			{!translationOnly && !immersiveReading && (
				<PdfCardStack
					selectionMenu={
						renderReadingControls
							? { ...cardSelectionMenu, state: null }
							: syncTexScope === "writing"
								? {
										...cardSelectionMenu,
										onAsk: undefined,
										onBookmark: undefined,
										showHighlight: false,
										showTranslate: true,
										contributionContext: undefined,
									}
								: cardSelectionMenu
					}
					citationPreview={cardCitationPreview}
					crossrefPreview={cardCrossrefPreview}
					linkUrlTip={cardLinkUrlTip}
					cardScreen={cardScreen}
					onCardHoverEnter={markCardHoverEnter}
					onCardHoverLeave={scheduleHoverHide}
					ask={cardAsk}
					translate={cardTranslate}
					visual={cardVisual}
				/>
			)}

			{renderReadingControls?.({
				page: currentPage,
				total: totalPages,
				goToPage: handleGoToPage,
				zoom: zoomLevel,
				setZoom: handleZoomSliderChange,
				fitWidth: handleFitWidth,
				selection: selectionMenu,
				closeSelection: closeSelectionMenu,
				pageText: () =>
					pageTextRects
						.get(currentPage - 1)
						?.map((run) => run.content)
						.join("\n") ?? "",
				search: {
					query: findQuery,
					update: (query) => {
						if (!findQuery && query) search?.startSearch();
						setFindQuery(query);
					},
					total: findTotal,
					active: findActiveIndex,
					next: handleFindNext,
					previous: handleFindPrev,
					close: handleCloseFind,
				},
			})}
			{!translationOnly && (!plainViewer || showBottomBar) && (
				<PdfBottomBar
					currentPage={currentPage}
					onGoToPage={handleGoToPage}
					totalPages={totalPages}
					pageField={pageField}
					onPageFieldChange={setPageField}
					pageFocusedRef={pageFocusedRef}
					onCommitPageField={handleCommitPageField}
					pdfTone={pdfTone}
					onSetPdfTone={setPdfTone}
					reader={readerEnabled}
					zoomLevel={readerEnabled ? readerScale : zoomLevel}
					onZoomChange={readerEnabled ? setReaderScale : handleZoomSliderChange}
					onFitWidth={readerEnabled ? () => setReaderScale(1) : handleFitWidth}
					elementSelecting={elementSelecting}
					elementSelectionAvailable={Boolean(engine)}
					elementSelectionDisabled={!engine}
					onToggleElementSelection={
						readerEnabled || plainViewer || immersiveReading || isRemotePaper
							? undefined
							: toggleElementSelection
					}
					isRemotePaper={isRemotePaper}
					presented={!immersiveReading || immersiveChrome}
					onExitImmersive={immersiveReading ? exitImmersiveReading : undefined}
				/>
			)}

			{/* Always mounted: the hint stays for its exit after the mode ends. */}
			{!translationOnly && !immersiveReading ? (
				<PdfElementSelectionHint
					hintRef={setElementHint}
					active={!readerEnabled && elementSelecting}
				/>
			) : null}

			{/* Left rails paint last: they are full-height overlays, so they cover
			    the bottom page / zoom bar and the jump-back chip instead of
			    reserving a lane for them. One slot, so at most one is mounted. */}
			{!translationOnly &&
				!immersiveReading &&
				syncTexScope !== "writing" &&
				activePanel === "outline" && (
					<PdfOutlinePanel
						editor={bookmarkEditor}
						currentPage={currentPage}
						outline={outline}
						onGoToPage={handleGoToPage}
					/>
				)}
			{!translationOnly &&
				!immersiveReading &&
				activePanel === "references" && (
					<PdfReferencesPanel vaultPath={vaultPath} paperPath={paperRelPath} />
				)}
			{!translationOnly &&
				!plainViewer &&
				!immersiveReading &&
				activePanel === "figures" && (
					<PdfFiguresPanel
						documentId={docId}
						paperAbsPath={layoutPaperAbsPath}
						paperRelPath={layoutPaperRelPath}
						isRemotePaper={isRemotePaper}
						onAnalyze={handleAnalyzeLayout}
						onJump={handleFiguresJump}
						onRenderThumb={handleRenderLayoutThumb}
						markdownByRegionId={layoutMarkdownByRegionId}
						onEnsureImages={handleEnsureLayoutImages}
					/>
				)}
		</div>
	);
}
