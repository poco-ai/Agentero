import { registerPdfDocumentSurface } from "@/lib/pdf/document-surface";
import { getTabs, workspaceStore } from "@/lib/workspace/store";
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
