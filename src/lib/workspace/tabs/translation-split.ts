import i18n from "@/i18n";
import { pdfComparisonDirection } from "@/lib/workspace/pdf-comparison-layout";
import {
	createPlaceholderTab,
	findCanonicalTab,
	normalizeTabPath,
} from "@/lib/workspace/tabs/model";
import type { DocTab } from "@/lib/workspace/tabs/types";

/**
 * Build a rendered-translation companion tab for a paper panel.
 * Returns null when the paper has no local folder path.
 */
export function createTranslationSplitPane(paperTab: DocTab): DocTab | null {
	if (!paperTab.path) return null;
	const isAttachment = Boolean(
		paperTab.sourcePdfKey?.startsWith("attachments/"),
	);
	const titleSource = isAttachment
		? paperTab.title
		: (paperTab.paperMeta?.title ?? paperTab.title);
	const title = titleSource
		? i18n.t("viewer:pdf.translation.tabTitle", {
				title: titleSource,
			})
		: i18n.t("viewer:pdf.translation.title");
	return {
		...createPlaceholderTab(paperTab.path, "translation"),
		pane: "translation",
		kind: "paper",
		title,
		paperMeta: paperTab.paperMeta,
		// If the source pane opened from local bytes, keep using bytes in the
		// translation pane. Do not reuse a source-side blob: URL here: blob leases
		// are scoped to the creating pane and may not resolve for the second
		// viewer (or may be revoked when the first pane closes).
		pdfUrl:
			paperTab.pdfUrl && !paperTab.pdfUrl.startsWith("blob:")
				? paperTab.pdfUrl
				: null,
		// Copy the PDF bytes so each pane owns its own buffer. EmbedPDF's worker
		// may transfer the underlying ArrayBuffer, so sharing the same reference
		// between panes can leave the second pane with a detached buffer.
		pdfBytes: paperTab.pdfBytes ? paperTab.pdfBytes.slice(0) : null,
		sourcePdfKey: paperTab.sourcePdfKey,
		requestedPdfKey: paperTab.requestedPdfKey,
		notesPath: paperTab.notesPath,
		loaded: true,
	};
}

/**
 * Source panel for a translation document id.
 * Restored `::translation` ids still resolve when the tab has not been stamped.
 */
export function findTranslationSourceId(
	tabs: readonly DocTab[],
	docId: string,
): string | null {
	const baseId = docId.replace(/::r\d+$/, "");
	const tab = tabs.find((candidate) => candidate.id === baseId);
	if (tab?.pane === "translation") {
		return findCanonicalTab(tabs, tab.path)?.id ?? null;
	}
	const marker = "::translation";
	if (baseId.endsWith(marker)) {
		const source = baseId.slice(0, -marker.length);
		if (!source) return null;
		return findCanonicalTab(tabs, source)?.id ?? source;
	}
	return null;
}

/**
 * Place the translation beside the source paper panel, or below it when the
 * panel's own settled width is too narrow for two readable columns.
 */
export function translationSplitPlacement(
	paperTabId: string,
	_tabs: DocTab[],
	availableWidth = typeof window === "undefined"
		? Number.POSITIVE_INFINITY
		: window.innerWidth,
): { direction: "right" | "below"; referencePanelId: string } {
	return {
		direction: pdfComparisonDirection(availableWidth),
		referencePanelId: paperTabId,
	};
}

/**
 * Open comparison pane rendering the same paper. Only the canonical body owns
 * the pair: a split copy or a NOTES tab closes without touching it.
 */
export function findTranslationPaneForPaper(
	tabs: readonly DocTab[],
	paperTab: DocTab | null,
): DocTab | null {
	if (
		paperTab?.kind !== "paper" ||
		paperTab.pane === "split" ||
		paperTab.pane === "translation"
	) {
		return null;
	}
	const paperPath = normalizeTabPath(paperTab.path);
	if (!paperPath) return null;
	return (
		tabs.find(
			(tab) =>
				tab.pane === "translation" && normalizeTabPath(tab.path) === paperPath,
		) ?? null
	);
}
