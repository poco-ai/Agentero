import {
	closeSidebarTranslation,
	openSidebarTranslation,
	sidebarPanelTarget,
	sidebarTranslationOpen,
} from "@/lib/workspace/sidebar-tabs";
import { registerPdfDocumentSurface } from "@/lib/workspace/viewer/pdf-document-surface";
import { getSidebarDocuments, sidebarDocuments } from "./sidebar-documents";

export function startSidebarPdfSurface() {
	return registerPdfDocumentSurface({
		id: "sidebar",
		tabs: getSidebarDocuments,
		subscribe: sidebarDocuments.subscribe,
		translationSourceId: (viewId) => {
			const target = sidebarPanelTarget(viewId);
			return target?.kind === "pdf" && target.pane === "translation"
				? target.sourceViewId
				: null;
		},
		translationPaneOpen: sidebarTranslationOpen,
		openTranslation: (viewId) => {
			const bytes = getSidebarDocuments().find(
				(tab) => tab.id === viewId,
			)?.pdfBytes;
			if (bytes) openSidebarTranslation(viewId, bytes);
		},
		closeTranslation: closeSidebarTranslation,
	});
}
