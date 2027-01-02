/**
 * Translation comparison split pane actions (open / close paired translation tab).
 */

import { normalizePath } from "@/lib/core/path";
import { stripEmbedPdfRevision } from "@/lib/pdf/document-id";
import { readLayoutSidecar } from "@/lib/pdf/layout/io";
import { mergeCaptionsIntoHosts } from "@/lib/pdf/layout/merge-captions";
import { buildLayoutDocumentResult } from "@/lib/pdf/layout/normalize";
import {
	getLayoutDocumentResult,
	setLayoutDocumentResult,
} from "@/lib/pdf/layout/store";
import { registerScrollSyncPair } from "@/lib/pdf/scroll-sync";
import { dockHandle } from "@/lib/workspace/dock-registry";
import { closeTab } from "@/lib/workspace/navigation";
import { getTabs, setTabs } from "@/lib/workspace/store";
import {
	createTranslationSplitPane,
	findNotesPaneForPaper,
	findTranslationPaneForPaper,
	translationSplitPlacement,
} from "@/lib/workspace/tabs";

/**
 * Open a rendered-translation panel to the right of the referenced paper panel.
 * When dual-pane translation is enabled, the full-document translate button
 * calls this after kicking off the layout translation job.
 */
export function openTranslationTab(
	paperTabId: string,
	paperAbsPath: string | null,
): void {
	if (!paperAbsPath) return;
	const tabs = getTabs();
	// The caller passes the viewer's document id; bytes-backed viewers suffix a
	// per-buffer revision (`tab::r<n>`), so fall back to the stripped form.
	const paperTab =
		tabs.find((t) => t.id === paperTabId) ??
		tabs.find((t) => t.id === stripEmbedPdfRevision(paperTabId));
	if (!paperTab) return;
	paperTabId = paperTab.id;

	const isAttachmentPdf = Boolean(
		paperTab.sourcePdfKey?.startsWith("attachments/"),
	);
	const paperKey = normalizePath(paperTab.path || paperAbsPath);
	const existing = tabs.find(
		(t) => t.pane === "translation" && normalizePath(t.path) === paperKey,
	);
	if (existing) {
		// Restored/reused translation tabs do not pass through the creation path;
		// re-bind the two PDF documents every time the source opens translation.
		registerScrollSyncPair(paperTabId, existing.id);
		dockHandle()?.activatePanel(existing.id);
		return;
	}

	const translationPane = createTranslationSplitPane(paperTab);
	if (!translationPane) return;
	registerScrollSyncPair(paperTabId, translationPane.id);
	// Re-use the source pane's in-memory layout result so the translation pane
	// does not have to re-read the sidecar or re-run layout analysis.
	const sourceLayout = getLayoutDocumentResult(paperTabId);
	if (sourceLayout) {
		setLayoutDocumentResult({
			...sourceLayout,
			documentId: translationPane.id,
		});
	} else if (paperAbsPath && !isAttachmentPdf) {
		// The source pane hasn't finished writing its result yet (rare race when
		// the user clicks translate immediately after opening the paper). Read the
		// sidecar asynchronously once it lands and seed the right pane so its auto-
		// start translation can begin without a manual layout re-run.
		void (async () => {
			const sidecar = await readLayoutSidecar(paperAbsPath);
			if (!sidecar) return;
			if (getLayoutDocumentResult(translationPane.id)) return;
			const result = buildLayoutDocumentResult(
				translationPane.id,
				mergeCaptionsIntoHosts([...sidecar.regions]),
				sidecar.regions,
			);
			setLayoutDocumentResult(result);
		})();
	}
	setTabs((prev) => [...prev, translationPane]);
	const placement = translationSplitPlacement(
		paperTabId,
		tabs,
		dockHandle()?.panelColumnWidth(paperTabId) ?? undefined,
	);
	const notesPath = paperTab.notesPath;
	const notesPane = notesPath ? findNotesPaneForPaper(tabs, notesPath) : null;
	const otherDirection = placement.direction === "right" ? "below" : "right";
	// Reuse the comparison column another paper already opened before adding a
	// new split. The settled source width alone is not a reliable signal here:
	// once the pair exists, each pane is half the original width.
	const companionAnchor =
		dockHandle()?.translationCompanionAnchor(paperTabId, placement.direction) ??
		dockHandle()?.translationCompanionAnchor(paperTabId, otherDirection) ??
		null;
	if (placement.direction === "right" && notesPane) {
		dockHandle()?.openPanel(translationPane, {
			direction: "within",
			referencePanelId: notesPane.id,
		});
	} else if (companionAnchor) {
		dockHandle()?.openPanel(translationPane, {
			direction: "within",
			referencePanelId: companionAnchor,
		});
	} else if (placement.direction === "below") {
		// A narrow comparison stacks the translation below the source paper.
		dockHandle()?.openPanel(translationPane, placement);
	} else {
		dockHandle()?.splitPanelRight(translationPane, placement.referencePanelId);
	}
}

/**
 * Close the rendered-translation pane paired with a paper body. Used by the
 * reading-view switch when it leaves 对照; the tab is not pushed to ⇧⌘T
 * history because switching views is not closing a document.
 */
export function closeTranslationTab(paperTabId: string): void {
	const tabs = getTabs();
	const paperTab =
		tabs.find((t) => t.id === paperTabId) ??
		tabs.find((t) => t.id === stripEmbedPdfRevision(paperTabId));
	const pane = findTranslationPaneForPaper(tabs, paperTab ?? null);
	if (!paperTab || !pane) return;
	closeTab(pane.id, { remember: false });
	// Closing the comparison pane returns the reader to the paper, not to the
	// NOTES tab that shared the right column.
	dockHandle()?.activatePanel(paperTab.id);
}
