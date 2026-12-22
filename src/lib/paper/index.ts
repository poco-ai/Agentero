export {
	paperAssetDownloadReasons,
	paperHasLocalPaperMd,
	paperHasLocalPdf,
	paperHasLocalTex,
	paperNeedsAssetDownload,
	paperNeedsRead,
} from "@/lib/paper/assets";
export {
	isPaperAttachmentsRoot,
	isUnderPaperAttachments,
	paperAttachmentChildren,
	paperAttachmentsNode,
	paperHasVisibleAttachments,
} from "@/lib/paper/attachments";
export {
	arePaperNotes,
	isPaperChildDocName,
	isPaperChildDocPath,
	isPaperNoteDocPath,
	PAPER_MAIN_NOTE_NAME,
	paperHasVisibleChildren,
	paperNoteDocs,
	paperRootDocChildren,
	paperSurfacesChildPath,
	paperVisibleChildren,
} from "@/lib/paper/children";
export {
	loadPaperMetadata,
	loadPaperOpenBundle,
	type PaperOpenBundle,
	paperCatalogPath,
} from "@/lib/paper/load-meta";
export {
	canAttemptPdfDownload,
	canonicalPaperPdfPath,
	findCanonicalPaperPdfPath,
	findLocalPdfPath,
	isPdfViewerSource,
	localFileToArrayBuffer,
	localImageToViewerSource,
	paperRemoteAssetsFromMetadata,
	retainViewerSource,
	revokePdfViewerSource,
} from "@/lib/paper/media";
export {
	isPaperAssetPath,
	isPaperAttachmentsDirName,
	isPaperInternalDirName,
	isPapersRoot,
	isUnderPapers,
	notesPathForPaper,
	PAPER_ATTACHMENTS_DIR,
	PAPER_INTERNAL_DIR_NAMES,
} from "@/lib/paper/paths";
export {
	formatPublicationDate,
	isPublicationDateInput,
	type PublicationDate,
	parsePublicationDate,
	publicationDateSortKey,
	publicationDateText,
	publicationDateTimeValue,
	publicationYearText,
} from "@/lib/paper/publication-date";
export {
	getRemoteArxivPaper,
	getRemoteArxivPaperByPath,
	isRemoteArxivPath,
	REMOTE_ARXIV_PREFIX,
	type RemotePaperItem,
	remoteArxivIdFromPath,
	remoteArxivPath,
	stageRemoteArxivPaper,
} from "@/lib/paper/remote-paper";
export {
	hasTitleMath,
	parseTitleMath,
	type TitleMathSegment,
} from "@/lib/paper/title-math";
export {
	formatAuthorsShort,
	formatPaperTreeLabel,
	PAPER_TREE_LABEL_MODES,
	PAPER_TREE_SORT_MODES,
	type PaperTreeLabelMode,
	type PaperTreeSortMode,
	sortFileTreeNodes,
} from "@/lib/paper/tree-label";
export type {
	PaperLibraryRow,
	PaperMetadata,
	PaperTag,
} from "@/lib/paper/types";
export {
	collectPaperFoldersFromTree,
	detectPaperDirectory,
	directoryHasPaperMarkers,
	isPaperDirectory,
	paperDeleteDescent,
	paperDirFromPath,
	resolvePapersParentDir,
} from "@/lib/vault/paper-folders";
