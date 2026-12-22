import { useSyncExternalStore } from "react";
import {
	type PdfDocumentSurface,
	pdfSurfaceForDocument,
	pdfTranslationPaneOpen,
	pdfTranslationSourceId,
	subscribePdfDocumentSurfaces,
} from "@/lib/workspace/viewer/pdf-document-surface";

export function usePdfTranslationSourceId(docId: string): string | null {
	return useSyncExternalStore(
		subscribePdfDocumentSurfaces,
		() => pdfTranslationSourceId(docId),
		() => pdfTranslationSourceId(docId),
	);
}

/** React binding: re-render when any surface's tab set changes. */
export function usePdfDocumentSurface(
	docId: string,
): PdfDocumentSurface | null {
	return useSyncExternalStore(
		subscribePdfDocumentSurfaces,
		() => pdfSurfaceForDocument(docId),
		() => pdfSurfaceForDocument(docId),
	);
}

/** React binding for {@link pdfTranslationPaneOpen}. */
export function usePdfTranslationPaneOpen(
	docId: string,
	paperKey: string | null,
): boolean {
	return useSyncExternalStore(
		subscribePdfDocumentSurfaces,
		() => pdfTranslationPaneOpen(docId, paperKey),
		() => pdfTranslationPaneOpen(docId, paperKey),
	);
}
