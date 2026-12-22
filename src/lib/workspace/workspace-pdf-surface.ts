import { getTabs, workspaceStore } from "@/lib/workspace/store";
import { registerPdfDocumentSurface } from "@/lib/workspace/viewer/pdf-document-surface";
import {
	closeTranslationTab,
	openTranslationTab,
} from "@/lib/workspace/viewer-actions";

export function startWorkspacePdfSurface() {
	return registerPdfDocumentSurface({
		id: "workspace",
		tabs: getTabs,
		subscribe: workspaceStore.subscribe,
		openTranslation: openTranslationTab,
		closeTranslation: closeTranslationTab,
	});
}
