/**
 * Dual-pane translation companion. Native text selection shares the reader
 * annotation actions while PDF text layers and ONNX layout stay unmounted; find searches the generated translated PDF instead
 * of the source text layer.
 */

import { useCapability } from "@embedpdf/core/react";
import type { PdfLinkAnnoObject } from "@embedpdf/models";
import { useDocumentManagerCapability } from "@embedpdf/plugin-document-manager/react";
import {
	GlobalPointerProvider,
	useInteractionManagerCapability,
} from "@embedpdf/plugin-interaction-manager/react";
import { type PageLayout, useScroll } from "@embedpdf/plugin-scroll/react";
import { useSearch } from "@embedpdf/plugin-search/react";
import { useZoom, ZoomGestureWrapper } from "@embedpdf/plugin-zoom/react";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import { AskPopover } from "@/components/viewer/pdf/cards/ask-popover";
import { PdfCitationPreview } from "@/components/viewer/pdf/cards/citation-preview";
import { PdfCrossrefPreview } from "@/components/viewer/pdf/cards/crossref-preview";
import { PdfLinkPreviewCard } from "@/components/viewer/pdf/cards/link-preview-card";
import { SelectionMenu } from "@/components/viewer/pdf/cards/selection-menu";
import { TranslateCard } from "@/components/viewer/pdf/cards/translate-card";
import { PdfFindBar } from "@/components/viewer/pdf/chrome/pdf-find-bar";
import { PdfTranslateProgressChip } from "@/components/viewer/pdf/chrome/pdf-translate-progress";
import { EMPTY_LAYOUT_REGIONS_BY_PAGE } from "@/components/viewer/pdf/constants";
import { usePdfEngineContext } from "@/components/viewer/pdf/engine-provider";
import { usePdfCompanionSelection } from "@/components/viewer/pdf/hooks/use-pdf-companion-selection";
import { usePdfFind } from "@/components/viewer/pdf/hooks/use-pdf-find";
import { usePdfHighlights } from "@/components/viewer/pdf/hooks/use-pdf-highlights";
import { usePdfLayoutRegions } from "@/components/viewer/pdf/hooks/use-pdf-layout-regions";
import { usePdfLayoutTranslate } from "@/components/viewer/pdf/hooks/use-pdf-layout-translate";
import { usePdfLinkPreviews } from "@/components/viewer/pdf/hooks/use-pdf-link-previews";
import { usePdfPaperTone } from "@/components/viewer/pdf/hooks/use-pdf-paper-tone";
import { usePdfReadingMode } from "@/components/viewer/pdf/hooks/use-pdf-reading-mode";
import { usePdfScrollSync } from "@/components/viewer/pdf/hooks/use-pdf-scroll-sync";
import { useSentenceGlyphRects } from "@/components/viewer/pdf/hooks/use-pdf-sentence-glyph-rects";
import { usePdfZoomControls } from "@/components/viewer/pdf/hooks/use-pdf-zoom-controls";
import { useReflowDisplayDocument } from "@/components/viewer/pdf/hooks/use-reflow-display-document";
import { getLinkDestination } from "@/components/viewer/pdf/layers/citation-links";
import {
	type PdfPageHandlers,
	PdfPageLayers,
	type PdfPageLayoutSlice,
	type PdfPageMarksSlice,
	type PdfPageModeSlice,
} from "@/components/viewer/pdf/layers/page-layers";
import { publishLayoutSentenceCatalog } from "@/components/viewer/pdf/layout-sentence-hover";
import { usePdfSentenceInteraction } from "@/components/viewer/pdf/layout-sentence-pairing";
import { reportLayoutSourcePeekPress } from "@/components/viewer/pdf/layout-source-peek";
import { ReaderEditor } from "@/components/viewer/pdf/reader/reader-editor";
import type { PdfViewerInnerProps } from "@/components/viewer/pdf/types";
import { ActiveCardScrollSync } from "@/components/viewer/pdf/viewport/active-card-scroll-sync";
import { DockviewViewport } from "@/components/viewer/pdf/viewport/dockview-viewport";
import { KeyboardScrollHandler } from "@/components/viewer/pdf/viewport/keyboard-scroll-handler";
import { PanDragHandler } from "@/components/viewer/pdf/viewport/pan-handler";
import { PdfHistoryKeyHandler } from "@/components/viewer/pdf/viewport/pdf-history-key-handler";
import { PdfScroller } from "@/components/viewer/pdf/viewport/pdf-scroller";
import { WheelZoomHandler } from "@/components/viewer/pdf/viewport/wheel-zoom-handler";
import { useSettings } from "@/hooks/use-app-stores";
import { usePdfTranslationSourceId } from "@/hooks/use-pdf-document-surface";
import { backgroundTasksStore } from "@/lib/jobs/background-tasks";
import { destinationInPageBox } from "@/lib/pdf/citation-dest-keys";
import { PdfAnnotationPlugin } from "@/lib/pdf/highlight/annotation-plugin";
import { partitionHighlightPaint } from "@/lib/pdf/highlight/translated-geometry";
import { mirrorLayoutResultToTranslation } from "@/lib/pdf/layout";
import {
	splitLayoutSentences,
	withHoverSentences,
} from "@/lib/pdf/layout/layout-sentences";
import {
	isInsideVisualLayoutRegion,
	sentenceHoverTextRegions,
} from "@/lib/pdf/layout/translatable";
import {
	getTranslatedLinkSource,
	subscribeTranslatedLinkSource,
} from "@/lib/pdf/layout/translated-link-source";
import { matchesLayoutTranslateTask } from "@/lib/pdf/layout/translation-observer";
import { scrollToPdfPoint } from "@/lib/pdf/region-navigation";
import { pickPdfSearchDocumentId } from "@/lib/pdf/search-target";
import { domSelectionSeed } from "@/lib/shell/find-seed";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { openWebLink } from "@/lib/workspace/open-web-link";

const EMPTY_PAGE_MAP = new Map();

const EMPTY_MARKS: PdfPageMarksSlice = {
	activeAskAnchor: null,
	activeTranslateAnchor: null,
	activeVisualTrace: null,
	focusedLayoutRegion: null,
	focusedLayoutFlash: false,
	focusedLayoutFlashToken: 0,
	focusedLayoutFlashOut: false,
	pinsByPage: EMPTY_PAGE_MAP,
	commentsByPage: EMPTY_PAGE_MAP,
	editingCommentId: null,
	commentWikiTarget: null,
	citationLinks: EMPTY_PAGE_MAP,
	textLinks: EMPTY_PAGE_MAP,
	activeCardId: null,
	hoveredCommentId: null,
	selectionCommentDraft: null,
	translateHighlightsByPage: EMPTY_PAGE_MAP,
	highlightQuotesByPage: EMPTY_PAGE_MAP,
	translatedHighlightsByPage: EMPTY_PAGE_MAP,
};

const NOOP = () => undefined;

const EMPTY_HANDLERS: PdfPageHandlers = {
	onOpenPin: NOOP,
	onCardHoverEnter: NOOP,
	onCardHoverLeave: NOOP,
	onCitationActivate: NOOP,
	onTextLinkActivate: NOOP,
	onCitationHover: NOOP,
	onTogglePageLayoutTranslate: NOOP,
	onRetryPageLayoutTranslate: NOOP,
	onDeleteHighlightAnnotation: NOOP,
	onEditHighlightAnnotation: NOOP,
	onChangeHighlightColor: NOOP,
	isSidecarAnnotation: () => true,
	onOpenComment: NOOP,
	onLeavePin: NOOP,
	onSaveComment: NOOP,
	onCancelComment: NOOP,
	onDeleteComment: NOOP,
	onCopyCommentLink: NOOP,
	onCopyCommentEmbed: NOOP,
	onAddCommentToChat: NOOP,
	onHoverComment: NOOP,
	onLeaveComment: NOOP,
	onCommitSelectionComment: NOOP,
	onSelectionCommentActiveChange: NOOP,
	onDismissSelectionComment: NOOP,
};

const PAGE_MODE: PdfPageModeSlice = {
	sentencePairing: true,
	translationOnly: true,
};

export function PdfTranslationViewerInner({
	docId,
	paperAbsPath = null,
	sourcePdfKey,
	paperRelPath = null,
	vaultPath = null,
	pdfPath = null,
	sourceBytes = null,
	pdfCacheBytes = null,
	isRemotePaper = false,
	importIdentifier,
	isActive = true,
	onHandle,
	onHighlightsChange,
	onOpenSettings,
}: PdfViewerInnerProps) {
	const pdfSentenceHover = useSettings((s) => s.pdfSentenceHover);
	usePdfScrollSync(docId);
	usePdfReadingMode(docId);
	const { provides: scroll } = useScroll(docId);
	const scrollRef = useRef(scroll);
	scrollRef.current = scroll;
	const { provides: docCap } = useDocumentManagerCapability();
	const docCapRef = useRef(docCap);
	docCapRef.current = docCap;
	// Interaction manager is registered; keep the capability subscribed so
	// GlobalPointerProvider / pan-zoom gestures stay wired.
	useInteractionManagerCapability();

	const { state: zoomState } = useZoom(docId);
	const zoomLevel = zoomState.currentZoomLevel || 1;
	const { zoomRef } = usePdfZoomControls(zoomLevel);
	const hostRef = useRef<HTMLDivElement>(null);
	const { engine } = usePdfEngineContext();
	const engineRef = useRef(engine);
	engineRef.current = engine;
	const { pdfTone } = usePdfPaperTone();
	const paperKey = paperRelPath || paperAbsPath || null;
	const isAttachmentPdf = Boolean(sourcePdfKey?.startsWith("attachments/"));
	const layoutPaperAbsPath = isAttachmentPdf ? null : paperAbsPath;
	const layoutPaperRelPath = isAttachmentPdf ? null : paperRelPath;
	const layoutPaperKey = isAttachmentPdf
		? (pdfPath ?? (paperKey ? `${paperKey}::${sourcePdfKey}` : docId))
		: paperKey;
	const sourceKey = usePdfTranslationSourceId(docId);

	const { layoutRawRegions, rawRegionsByPage } = usePdfLayoutRegions(docId);
	const {
		layoutTranslateItemsByPage,
		layoutTranslatePageStateByPage,
		layoutTranslateActive,
		layoutTranslateRunning,
		layoutTranslateRetranslating,
		retranslateWithCurrent,
		layoutTranslatePreparing,
		layoutTranslateWaiting,
		layoutTranslateQueued,
		layoutTranslateProgress,
		layoutTranslatePageCounts,
		layoutTranslatePartial,
		retryReflow,
		reflowReady,
		reflowOutput,
		exportTranslatedPdf,
		ensureLayoutTranslate,
		cancelLayoutTranslate,
		layoutTranslateStatus,
		togglePageLayoutTranslate,
		retryPageLayoutTranslate,
	} = usePdfLayoutTranslate({
		reflowContext: () => {
			const engine = engineRef.current,
				document = docCapRef.current?.getDocument(docId);
			return engine && document ? { engine, document } : null;
		},
		docId,
		layoutRawRegions,
		translationPane: true,
		translationSourceId: sourceKey,
		paperAbsPath: layoutPaperAbsPath,
		paperRelPath: layoutPaperRelPath,
		paperKey: layoutPaperKey,
		vaultPath,
		pdfBytes: pdfCacheBytes ?? sourceBytes,
	});

	const hoverRegions = pdfSentenceHover ? layoutRawRegions : null;
	useEffect(() => {
		if (!hoverRegions) {
			publishLayoutSentenceCatalog(docId, []);
			return;
		}
		const translated = [...layoutTranslateItemsByPage.values()]
			.flat()
			.filter((item) => !isInsideVisualLayoutRegion(item, hoverRegions))
			.map((item) => withHoverSentences(item));
		const translatedIds = new Set(translated.map((item) => item.id));
		// Blocks that are not translated yet still occupy the source PDF on
		// this pane. Publish their sentences so a hover can paint there.
		const source = sentenceHoverTextRegions(hoverRegions)
			.filter((region) => !translatedIds.has(region.id))
			.map((region) => ({
				id: region.id,
				pageIndex: region.pageIndex,
				bbox: region.bbox,
				source: region.text ?? "",
				sentences: splitLayoutSentences(region.text ?? "").map((quote) => ({
					quote,
					translated: "",
				})),
			}));
		publishLayoutSentenceCatalog(docId, [...source, ...translated]);
	}, [docId, layoutTranslateItemsByPage, hoverRegions]);
	useEffect(() => {
		return () => {
			publishLayoutSentenceCatalog(docId, []);
		};
	}, [docId]);
	usePdfSentenceInteraction(docId, hostRef, undefined, {
		enabled: hoverRegions !== null,
	});
	const { provides: annotationCap } = useCapability<PdfAnnotationPlugin>(
		PdfAnnotationPlugin.id,
	);
	const onHighlightsChangeRef = useRef(onHighlightsChange);
	onHighlightsChangeRef.current = onHighlightsChange;
	const highlights = usePdfHighlights({
		annotationCap,
		docCap,
		docId,
		paperAbsPath,
		sourcePdfKey,
		vaultPath,
		paperKey,
		totalPages: docCap?.getDocument(docId)?.pages.length ?? 0,
		onHighlightsChangeRef,
	});
	const selection = usePdfCompanionSelection({
		docId,
		hostRef,
		zoomRef,
		engineRef,
		docCapRef,
		enabled: layoutTranslateActive,
		isActive,
		itemsByPage: layoutTranslateItemsByPage,
		paperRelPath,
		paperAbsPath,
		sourcePdfKey,
		highlights,
		sentenceSelection: pdfSentenceHover,
	});
	const { selectionMenu, actions, ask, translation } = selection;
	const [translationBounds, setTranslationBounds] = useState<DOMRectReadOnly>();
	const highlightPaint = useMemo(
		() => partitionHighlightPaint(highlights.highlights),
		[highlights.highlights],
	);
	// English glyph boxes, same as the source pane. A word or half-sentence
	// highlight only finds its sentence by overlap; quote text misses it.
	const sentenceRectsByItemId = useSentenceGlyphRects({
		engine,
		docCapRef,
		docId,
		itemsByPage: layoutTranslateItemsByPage,
		highlightQuotesByPage: highlightPaint.quotesByPage,
	});

	const reflowDisplayDocument = useReflowDisplayDocument(
		docCap,
		reflowOutput,
		docId,
	);
	const searchDocumentId = pickPdfSearchDocumentId({
		sourceDocumentId: docId,
		translatedDocumentId: reflowDisplayDocument?.id,
		translationVisible: layoutTranslatePageStateByPage.size > 0,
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
		search,
		searchState,
		scroll,
		paperPath: paperRelPath,
		getSeed: () =>
			domSelectionSeed(hostRef.current) ??
			selectionMenu?.copyText ??
			selectionMenu?.anchor.quote ??
			null,
	});
	const findNextRef = useRef(findNext);
	findNextRef.current = findNext;
	const handleFindNext = useCallback(() => {
		findNextRef.current();
	}, []);
	const findPrevRef = useRef(findPrev);
	findPrevRef.current = findPrev;
	const handleFindPrev = useCallback(() => {
		findPrevRef.current();
	}, []);
	const closeFindRef = useRef(closeFind);
	closeFindRef.current = closeFind;
	const handleCloseFind = useCallback(() => {
		closeFindRef.current();
	}, []);

	// `openTranslationTab` seeds a snapshot at open time; if layout analysis was
	// still running then, mirror the source result when it lands so the
	// auto-start below can fire.
	useEffect(() => {
		if (!sourceKey) return;
		return mirrorLayoutResultToTranslation(docId, sourceKey);
	}, [docId, sourceKey]);

	const translationAutoStartedRef = useRef(false);
	const hadLayoutRegionsRef = useRef(false);
	const layoutTranslateActiveRef = useRef(layoutTranslateActive);
	layoutTranslateActiveRef.current = layoutTranslateActive;
	const layoutTranslateRunningRef = useRef(layoutTranslateRunning);
	layoutTranslateRunningRef.current = layoutTranslateRunning;
	const ensureLayoutTranslateRef = useRef(ensureLayoutTranslate);
	ensureLayoutTranslateRef.current = ensureLayoutTranslate;
	/** Stop also ends local page generation, not just a Host job. */
	const handleStopTranslate = useCallback(() => {
		cancelLayoutTranslate({ stopTypeset: true });
	}, [cancelLayoutTranslate]);
	// A shared job for this paper can outlive a 译文 run: switching to 对照 while
	// 重译整篇 is still working mounts this pane on top of its cached sidecar.
	const liveTranslateJobId = useStore(backgroundTasksStore, (store) => {
		if (!layoutPaperRelPath) return null;
		const task = store.tasks.find(
			(task) =>
				(task.status === "running" || task.status === "queued") &&
				matchesLayoutTranslateTask(task, vaultPath, layoutPaperRelPath),
		);
		return task?.id ?? null;
	});
	/** Job this pane already followed; one ensure() per job, never a retry loop. */
	const followedTranslateJobRef = useRef<string | null>(null);

	useEffect(() => {
		const hasRegions = (layoutRawRegions?.length ?? 0) > 0;
		if (hasRegions) {
			hadLayoutRegionsRef.current = true;
		} else if (hadLayoutRegionsRef.current) {
			translationAutoStartedRef.current = false;
			hadLayoutRegionsRef.current = false;
		}
		// Remote panes get layout from the source viewer or the cached sidecar.
		// The local JobCenter cannot analyze a remote vault handle.
		if (!hasRegions && isRemoteVaultHandle(vaultPath)) return;
		// 对照 puts every progress/stop surface in this pane, so a live job must
		// be followed even when cached blocks are already painted. Only once per
		// job: clicking stop flips the local status to "cancelled" before the Host
		// row leaves "running", and another ensure() would set the status back to
		// running and undo that stop. `ensureLayoutTranslate` attaches to the
		// existing job without stopping or hiding anything.
		const followJob =
			liveTranslateJobId !== null &&
			liveTranslateJobId !== followedTranslateJobRef.current &&
			!layoutTranslateRunning &&
			layoutTranslateStatus !== "cancelled";
		if (
			!followJob &&
			(translationAutoStartedRef.current ||
				layoutTranslateActive ||
				layoutTranslateRunning)
		)
			return;
		// A replayed mount can abort the first request in Strict Mode. Defer
		// startup so the final mount owns it and any source handoff can paint.
		const timer = window.setTimeout(
			() => {
				if (followJob) {
					followedTranslateJobRef.current = liveTranslateJobId;
				} else if (
					translationAutoStartedRef.current ||
					layoutTranslateActiveRef.current ||
					layoutTranslateRunningRef.current
				) {
					return;
				}
				translationAutoStartedRef.current = true;
				ensureLayoutTranslateRef.current();
			},
			followJob || !hasRegions ? 0 : 250,
		);
		return () => window.clearTimeout(timer);
	}, [
		layoutRawRegions,
		layoutTranslateActive,
		layoutTranslateRunning,
		layoutTranslateStatus,
		liveTranslateJobId,
		vaultPath,
	]);

	useEffect(() => {
		onHandle?.(null);
		return () => onHandle?.(null);
	}, [onHandle]);

	const linkSource = useSyncExternalStore(
		subscribeTranslatedLinkSource,
		() => getTranslatedLinkSource(sourceKey),
		() => getTranslatedLinkSource(sourceKey),
	);
	const linkInkByKey = linkSource.inkByKey;
	const glyphRunsByPage = linkSource.glyphRunsByPage;

	const pageMarks = useMemo<PdfPageMarksSlice>(
		() => ({
			...EMPTY_MARKS,
			citationLinks: linkSource.citationLinks,
			textLinks: linkSource.textLinks,
			translatedHighlightsByPage: highlightPaint.translatedByPage,
			highlightQuotesByPage: highlightPaint.quotesByPage,
			selectionCommentDraft: selection.noteDraft,
		}),
		[linkSource, highlightPaint, selection.noteDraft],
	);

	const pageLayout = useMemo<PdfPageLayoutSlice>(
		() => ({
			selectableRegionsByPage: EMPTY_LAYOUT_REGIONS_BY_PAGE,
			rawRegionsByPage,
			layoutOverlayVisible: false,
			layoutTranslateItemsByPage,
			layoutTranslatePageStateByPage,
			linkInkByKey,
			glyphRunsByPage,
			sentenceRectsByItemId,
		}),
		[
			rawRegionsByPage,
			layoutTranslateItemsByPage,
			layoutTranslatePageStateByPage,
			linkInkByKey,
			glyphRunsByPage,
			sentenceRectsByItemId,
		],
	);

	const activateCitation = useCallback(
		(link: PdfLinkAnnoObject) => {
			const raw = getLinkDestination(link.target);
			if (!raw) return;
			// PDFium reports user space. EmbedPDF page size is the visible box,
			// so a CropBox that does not start at (0, 0) has to be subtracted
			// before the top-left conversion.
			const destination = destinationInPageBox(raw, linkSource.pageOrigins);
			const page =
				docCapRef.current?.getDocument(docId)?.pages[destination.pageIndex];
			const height = page?.size.height ?? 0;
			const width = page?.size.width ?? 0;
			const anchored = destination.pdfY > 0 || destination.pdfX != null;
			scrollToPdfPoint(
				scrollRef.current,
				destination.pageIndex,
				anchored && height > 0
					? {
							x:
								destination.pdfX != null && width > 0
									? Math.max(0, destination.pdfX)
									: 0,
							y: Math.max(0, height - destination.pdfY),
						}
					: undefined,
			);
		},
		[docId, linkSource.pageOrigins],
	);

	const {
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
		engineRef,
		docCapRef,
		docId,
		annotationCap: null,
		hostRef,
		zoomRef,
		vaultPath,
		paperPath: paperRelPath,
		paperAbsPath,
		sourceBytes,
		isRemotePaper,
		importIdentifier,
		suppression: selectionMenu ? "cancel" : null,
	});

	const [editing, setEditing] = useState<string | null>(null);
	const selected = editing
		? highlights.highlights.find((mark) => mark.id === editing)
		: undefined;
	useEffect(() => {
		if (!isActive || selectionMenu || selection.noteDraft) setEditing(null);
	}, [isActive, selectionMenu, selection.noteDraft]);
	const pageMode = PAGE_MODE;
	const pageHandlers = useMemo<PdfPageHandlers>(
		() => ({
			...EMPTY_HANDLERS,
			onEditHighlightAnnotation: setEditing,
			onTogglePageLayoutTranslate: togglePageLayoutTranslate,
			onRetryPageLayoutTranslate: retryPageLayoutTranslate,
			onCitationActivate: activateCitation,
			onTextLinkActivate: openWebLink,
			onCitationHover: handleLinkHover,
			onLinkUrlHover: handleLinkUrlHover,
			onCommitSelectionComment: selection.commitNote,
			onDismissSelectionComment: selection.dismissNote,
		}),
		[
			togglePageLayoutTranslate,
			retryPageLayoutTranslate,
			activateCitation,
			handleLinkHover,
			handleLinkUrlHover,
			selection.commitNote,
			selection.dismissNote,
		],
	);

	const renderPage = useCallback(
		({ pageIndex, width, height, rotatedWidth, rotatedHeight }: PageLayout) => (
			<PdfPageLayers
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
				annotationCap={isRemotePaper ? null : annotationCap}
				marks={pageMarks}
				layout={pageLayout}
				mode={pageMode}
				handlers={pageHandlers}
			/>
		),
		[
			docId,
			pdfTone,
			zoomRef,
			pageMarks,
			isRemotePaper,
			annotationCap,
			pageLayout,
			pageHandlers,
			reflowDisplayDocument,
			searchDocumentId,
			searchScale,
		],
	);

	return (
		<div
			ref={hostRef}
			data-pdf-root
			data-sentence-hover={pdfSentenceHover ? undefined : "off"}
			className="content-arrive relative flex h-full min-h-0 w-full select-none flex-col"
		>
			<DockviewViewport
				documentId={docId}
				hostRef={hostRef}
				className="min-h-0 min-w-0 flex-1"
			>
				<ActiveCardScrollSync
					active={!!selectionMenu}
					onScroll={selection.rePlaceSelectionMenu}
				/>
				<PdfHistoryKeyHandler
					active={isActive}
					hostRef={hostRef}
					onReplay={highlights.replayAnnotationHistory}
				/>
				<WheelZoomHandler docId={docId} />
				<KeyboardScrollHandler
					documentId={docId}
					active={isActive}
					hostRef={hostRef}
				/>
				<PanDragHandler
					active={isActive}
					hostRef={hostRef}
					allowLeftDrag={false}
					onClickWithoutDrag={(target, point) =>
						reportLayoutSourcePeekPress(docId, target, point)
					}
				/>
				<ZoomGestureWrapper documentId={docId} enableWheel={false}>
					<GlobalPointerProvider documentId={docId}>
						<PdfScroller documentId={docId} renderPage={renderPage} />
					</GlobalPointerProvider>
				</ZoomGestureWrapper>
			</DockviewViewport>
			<PdfFindBar
				open={findOpen}
				inputRef={findInputRef}
				query={findQuery}
				onQueryChange={setFindQuery}
				total={findTotal}
				activeResultIndex={findActiveIndex}
				onFindNext={handleFindNext}
				onFindPrev={handleFindPrev}
				onClose={handleCloseFind}
			/>
			<PdfTranslateProgressChip
				layoutTranslateRunning={layoutTranslateRunning}
				layoutTranslateRetranslating={layoutTranslateRetranslating}
				onRetranslateWithCurrent={retranslateWithCurrent}
				layoutTranslatePreparing={layoutTranslatePreparing}
				layoutTranslateWaiting={layoutTranslateWaiting}
				layoutTranslateQueued={layoutTranslateQueued}
				layoutTranslateProgress={layoutTranslateProgress}
				layoutTranslatePageCounts={layoutTranslatePageCounts}
				layoutTranslatePartial={layoutTranslatePartial}
				onRetryReflow={retryReflow}
				// 对照 mode hands the export control to this pane: it owns the
				// generated pages the reader toolbar would otherwise export.
				onExport={reflowReady ? exportTranslatedPdf : undefined}
				// Cancel the paper's job outright, like the reader toolbar's stop:
				// this pane may not have attached yet when the click lands. A settled
				// job can still be generating pages here, so stop that build too.
				onStop={handleStopTranslate}
			/>
			{selected && !isRemotePaper && (
				<ReaderEditor
					key={selected.id}
					mark={selected}
					onClose={() => setEditing(null)}
					actions={{
						marks: highlights.highlights,
						draft: selection.noteDraft,
						saveDraft: selection.commitNote,
						closeDraft: selection.dismissNote,
						update: highlights.updateHighlightComment,
						recolor: highlights.updateHighlightColor,
						remove: highlights.deleteHighlightAnnotation,
						editable: highlights.isSidecarAnnotation,
					}}
				/>
			)}
			{typeof document !== "undefined"
				? createPortal(
						<>
							{selectionMenu ? (
								<SelectionMenu
									screen={selectionMenu.screen}
									avoidBounds={
										translation.translation ? translationBounds : undefined
									}
									selectionText={
										selectionMenu.copyText ?? selectionMenu.anchor.quote
									}
									onHighlight={actions.handleHighlight}
									onAsk={actions.handleMenuAsk}
									onAddToChat={actions.handleMenuAddToChat}
									onTranslate={selection.translateSelection}
									onCopy={actions.handleMenuCopy}
									onNote={selection.openNote}
									showHighlight={
										!isRemotePaper && selectionMenu.pages.length > 0
									}
								/>
							) : null}
							{ask.ask ? (
								<AskPopover
									thread={ask.ask.thread}
									screen={ask.ask.screen}
									streaming={ask.streaming}
									error={ask.askError}
									statusText={ask.askStatus}
									onSend={ask.sendAskQuestion}
									onResend={ask.resendAskQuestion}
									onHide={ask.hideAsk}
									onDelete={ask.deleteAsk}
									onStop={ask.stopAskStreaming}
								/>
							) : null}
							{translation.translation ? (
								<TranslateCard
									screen={translation.translation.screen}
									sourceText={translation.translation.selection.text}
									mode={translation.translation.mode}
									onModeChange={translation.switchMode}
									result={translation.translation.result}
									streaming={translation.translation.streaming}
									error={translation.translation.error}
									onHide={translation.close}
									onBoundsChange={
										selectionMenu ? setTranslationBounds : undefined
									}
									onOpenSettings={
										onOpenSettings ??
										(() => {
											void openSettingsWindow("translate");
										})
									}
								/>
							) : null}
							{citationPreview ? (
								<PdfCitationPreview
									screen={citationPreview.screen}
									matched={citationPreview.matched}
									paperPath={paperRelPath ?? null}
									importMenu={citationImportMenu}
									onPointerEnter={markCitationHoverEnter}
									onPointerLeave={scheduleCitationHide}
								/>
							) : null}
							{crossrefPreview ? (
								<PdfCrossrefPreview
									screen={crossrefPreview.screen}
									kind={crossrefPreview.kind}
									page={crossrefPreview.page}
									image={crossrefPreview.image}
									targetSize={crossrefPreview.targetSize}
									onPointerEnter={markCrossrefHoverEnter}
									onPointerLeave={scheduleCrossrefHide}
								/>
							) : null}
							{linkUrlTip ? (
								<PdfLinkPreviewCard
									key={linkUrlTip.url}
									url={linkUrlTip.url}
									screen={linkUrlTip.screen}
									onPointerEnter={markLinkUrlHoverEnter}
									onPointerLeave={scheduleLinkUrlHide}
								/>
							) : null}
						</>,
						document.body,
					)
				: null}
		</div>
	);
}
