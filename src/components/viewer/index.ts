/**
 * Public surface of the lightweight document viewers.
 *
 * `PdfViewer` is intentionally NOT re-exported from this barrel: importing it
 * statically would defeat `lazy(PdfViewer)` and pull EmbedPDF / PDFium into
 * every caller. Import `PdfViewer` directly from `@/components/viewer/pdf/pdf-viewer`
 * (preferring `lazy()` outside dedicated PDF surfaces), and prefer direct leaf
 * imports for `html-viewer`, `image-viewer`, `panels/annotations-panel`, and
 * `pdf-viewer-registry`.
 */

export { HtmlViewer } from "@/components/viewer/html-viewer";
export { ImageViewer } from "@/components/viewer/image-viewer";
export {
	AnnotationsPanel,
	type AskRow,
	type VisualTraceRow,
} from "@/components/viewer/panels/annotations-panel";
export type { PdfViewerHandle } from "@/components/viewer/pdf/pdf-viewer";
export {
	registerPdfHandle,
	resolveActivePdfHandle,
} from "@/lib/workspace/viewer/pdf-viewer-registry";
