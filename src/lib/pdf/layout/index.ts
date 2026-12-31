export { getPdfAiRuntime } from "@/lib/pdf/layout/ai-runtime";
export {
	isLayoutRegionActivation,
	LAYOUT_REGION_CLICK_MOVE_TOLERANCE_PX,
	type LayoutRegionActivation,
	type PointerOrigin,
} from "@/lib/pdf/layout/click-guard";
export {
	LAYOUT_KIND_BORDER,
	LAYOUT_KIND_FILL,
	LAYOUT_KIND_HEX,
	layoutKindBorder,
	layoutKindFill,
	layoutKindHex,
} from "@/lib/pdf/layout/colors";
export {
	formatLayoutPageRanges,
	type LayoutCompletenessWarning,
} from "@/lib/pdf/layout/completeness";
export {
	LAYOUT_HINT_MIN_REGION_H_PX,
	LAYOUT_HINT_MIN_REGION_W_PX,
	LAYOUT_SELECT_MIN_AREA,
	LAYOUT_SIDEBAR_MIN_SCORE,
} from "@/lib/pdf/layout/constants";
export {
	bboxContainment,
	bboxIoU,
	type DedupeLayoutOptions,
	dedupeLayoutRegions,
} from "@/lib/pdf/layout/dedupe";
export {
	type LayoutElementBox,
	type LayoutElementBoxKey,
	layoutElementBoxes,
	layoutElementCaptionPage,
	layoutElementNeedsCrop,
	layoutElementPreview,
	layoutElementQuote,
} from "@/lib/pdf/layout/element-selection";
export {
	type ElementSentenceHit,
	type ElementSentenceMember,
	elementSentenceAtPoint,
	mergeSentenceItems,
	type SentenceFractionRect,
	type SentenceItem,
	type SentenceLocate,
} from "@/lib/pdf/layout/element-sentence";
export {
	enqueuePaperLayoutAnalysis,
	forcePaperLayoutAnalysis,
	LayoutReanalyzeError,
	resolveActiveVaultPaperRelPath,
	runPaperLayoutAnalysisJob,
} from "@/lib/pdf/layout/enqueue-paper-layout";
export {
	analyzePaperLayoutHeadless,
	type HeadlessLayoutResult,
} from "@/lib/pdf/layout/headless-analyze";
export {
	type HeadlessTranslateResult,
	registerLayoutTranslateTaskExecutor,
	translatePaperLayoutHeadless,
} from "@/lib/pdf/layout/headless-translate";
export {
	bboxArea,
	hoverableLayoutRegions,
	hoverableLayoutRegionsByPage,
	hoverableLayoutRegionsOnPage,
	pickLayoutRegionAtPoint,
	pickSelectableLayoutRegion,
	pointInBbox,
	rawLayoutRegionsByPage,
	rectsIntersect,
	selectableLayoutRegions,
	selectableLayoutRegionsByPage,
} from "@/lib/pdf/layout/hit-test";
export {
	LAYOUT_SIDECAR_FILE,
	LAYOUT_SIDECAR_SCHEMA_VERSION,
	layoutIndexPath,
	layoutSidecarBlocksAnalysis,
	layoutSidecarNeedsViewerReload,
	layoutSidecarPath,
	layoutSidecarWasReplaced,
	type PdfLayoutSidecar,
	parseLayoutSidecar,
	readLayoutIndex,
	readLayoutSidecar,
	writeLayoutIndex,
	writeLayoutIndexFromRaw,
	writeLayoutSidecar,
} from "@/lib/pdf/layout/io";
export {
	isAlgorithmLayoutKind,
	isCaptionLayoutKind,
	isFigureLayoutKind,
	isFormulaLayoutKind,
	isFormulaNumberLayoutKind,
	isLayoutBodyTextKind,
	isLayoutElementTextKind,
	isLayoutTranslatableKind,
	isLayoutTranslateHeadingKind,
	isLayoutVisualKind,
	isSidebarLayoutKind,
	isTableLayoutKind,
	isTextLayoutKind,
	layoutDedupeGroup,
	layoutKindI18nKey,
	layoutLabelToKind,
} from "@/lib/pdf/layout/labels";
export {
	buildLayoutIndexItems,
	buildLayoutIndexSidecar,
	buildLayoutRegionMarkdownMap,
	formatLayoutRegionMarkdownImage,
	isValidRegionImageRel,
	LAYOUT_INDEX_SCHEMA_VERSION,
	type LayoutIndexBbox,
	type LayoutIndexItem,
	type LayoutIndexKind,
	type LayoutIndexSection,
	type LayoutIndexSidecar,
	parseLayoutIndexSidecar,
	regionImageRelPath,
	slugFromTitle,
} from "@/lib/pdf/layout/layout-index";
export {
	applyLayoutTranslateSidecar,
	countPendingLayoutTranslateItems,
	currentLayoutTranslateCacheKey,
	flushLayoutTranslateSidecar,
	groupLayoutTranslateItemsByPage,
	hasPendingLayoutTranslateItems,
	hydrateLayoutTranslateItems,
	isLayoutTranslateItemPainted,
	LAYOUT_TRANSLATE_MAX_CHARS,
	type LayoutTranslateCacheHydration,
	type LayoutTranslateCacheKey,
	type LayoutTranslateItem,
	type LayoutTranslateJobStatus,
	type LayoutTranslateRunScope,
	type LayoutTranslateSidecarReadOptions,
	layoutTranslatePendingPageRange,
	layoutTranslateSidecarCacheKey,
	persistLayoutTranslateSidecarBestEffort,
	readLayoutTranslateSidecar,
	runLayoutRegionTranslate,
	sameLayoutTranslateCacheKey,
	sameLayoutTranslateLanguage,
	toLayoutTranslateItems,
} from "@/lib/pdf/layout/layout-translate-reliable";
export {
	buildLayoutTranslateChains,
	isLayoutParagraphContinuation,
	joinContinuationSources,
	LAYOUT_TRANSLATE_CHAIN_MAX_CHARS,
	LAYOUT_TRANSLATE_CHAIN_MAX_MEMBERS,
	type LayoutTranslateChain,
	normalizeLayoutSourceText,
	splitChainTranslation,
} from "@/lib/pdf/layout/layout-translate-source";
export {
	areFigureNeighbors,
	bboxCoveredBy,
	bboxFullyContains,
	buildFigureBboxWithFullTitle,
	type CaptionPlacement,
	captionAttachScore,
	captionCompatibleWithHost,
	compareLayoutReadingOrder,
	connectedPanelGroups,
	formulaSortAnchor,
	hostFamily,
	isMainAlgorithmCaption,
	isMainFigureCaption,
	isMainTableCaption,
	isSubpanelCaption,
	LAYOUT_MERGE,
	type LayoutHostFamily,
	layoutReadingColumn,
	mergeCaptionsIntoHosts,
	mergeFormulasByNumber,
	panelInTitleColumn,
	panelsAboveTitle,
	preferredCaptionPlacement,
	requireFigureTitles,
	resolveFigureBboxOverlaps,
	selectClusterForTitle,
	selectFormulasForNumber,
	suppressOrphanFiguresInsideClusters,
	suppressSpuriousFigureDetections,
	unionBbox,
	verticalCeilingForTitle,
} from "@/lib/pdf/layout/merge-captions";
export {
	ensureLayoutModel,
	getLayoutModelStatus,
	layoutModelLocalUrl,
	prefetchLayoutModel,
} from "@/lib/pdf/layout/model";
export {
	buildLayoutDocumentResult,
	documentLayoutToResult,
	pageLayoutToRegions,
	regionsFromDocumentLayout,
	summarizeLayoutResult,
} from "@/lib/pdf/layout/normalize";
export {
	type RunLayoutAnalysisOptions,
	runDocumentLayoutAnalysis,
} from "@/lib/pdf/layout/run-analysis";
export {
	CITATION_FOCUS_FLASH_MS,
	clearLayoutDocumentResult,
	dismissLayoutFocusFlash,
	type FocusedLayoutSnapshot,
	type FocusedLayoutState,
	getLayoutDocumentResult,
	LAYOUT_FLASH_DISMISS_MS,
	layoutAnalysisStore,
	layoutDocumentKey,
	layoutKindFromCitationFragment,
	layoutKindFromRegionId,
	layoutSentenceScope,
	mirrorLayoutResultToTranslation,
	normalizeLayoutPaperKey,
	setFocusedLayoutRegion,
	setLayoutAnalysisUi,
	setLayoutDocumentResult,
	setLayoutOverlayVisible,
	toggleLayoutOverlayVisible,
	translationSourceKey,
} from "@/lib/pdf/layout/store";
export {
	attachTitlesFromTextRuns,
	type CaptionRole,
	captionRoleFromGeometry,
	captionRoleFromText,
	enrichCaptionRegionsWithText,
	resolveCaptionRole,
	textFromRunsInBbox,
} from "@/lib/pdf/layout/title-text";
export {
	isInsideVisualLayoutRegion,
	listTranslatableLayoutRegions,
} from "@/lib/pdf/layout/translatable";
export {
	isInsidePreservedRegion,
	type LayoutPreserveReason,
	preservedLayoutRegions,
} from "@/lib/pdf/layout/translation-exclusions";
export type {
	LayoutAnalysisUiStatus,
	PdfLayoutDocumentResult,
	PdfLayoutKind,
	PdfLayoutRegion,
} from "@/lib/pdf/layout/types";
