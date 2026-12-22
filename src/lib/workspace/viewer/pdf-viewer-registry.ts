/**
 * PDF viewer imperative handles by tab id.
 *
 * Delegates storage and change notifications to the unified
 * {@link ViewHandleRegistry}.
 */

import { getVaultPath, vaultStore } from "@/lib/vault/store";
import { getActiveTab, getTabs } from "@/lib/workspace/store";
import {
	paperAbsFromWorkspaceTab,
	pdfTabIdForPaper,
} from "@/lib/workspace/tabs/paper";
import {
	getViewHandle,
	type PdfViewerHandle,
	setViewHandleFacet,
	subscribeViewHandleFacet,
} from "@/lib/workspace/view-handle-registry";

export type { PdfViewerHandle };

export function subscribePdfHandles(listener: () => void): () => void {
	return subscribeViewHandleFacet("pdf", listener);
}

export function registerPdfHandle(
	tabId: string,
	handle: PdfViewerHandle | null,
): void {
	setViewHandleFacet(tabId, "pdf", handle ?? undefined);
}

export function pdfHandleFor(tabId: string | null): PdfViewerHandle | null {
	if (!tabId) return null;
	return getViewHandle(tabId)?.pdf ?? null;
}

/**
 * Handle for the paper the user is currently reading.
 *
 * Handles are keyed by the PDF **body** tab id. With the default PDF|NOTES
 * split, Dockview often leaves NOTES as `activeTabId` even while the PDF pane
 * is visible — callers must not require `activeTab.mode === "pdf"`.
 * Same fallback pattern as the annotations side panel.
 */
export function resolveActivePdfTabId(): string | null {
	const active = getActiveTab();
	const candidates: string[] = [];

	if (active?.mode === "pdf") {
		candidates.push(active.id);
	}

	const paperAbs = paperAbsFromWorkspaceTab(
		active,
		getVaultPath(),
		vaultStore.getState().paperFolders,
	);
	if (paperAbs) {
		const bodyId = pdfTabIdForPaper(paperAbs, getTabs());
		if (bodyId && !candidates.includes(bodyId)) candidates.push(bodyId);
	}

	for (const id of candidates) {
		if (getViewHandle(id)?.pdf) return id;
	}
	return null;
}

export function resolveActivePdfHandle(): PdfViewerHandle | null {
	const id = resolveActivePdfTabId();
	return id ? (getViewHandle(id)?.pdf ?? null) : null;
}
