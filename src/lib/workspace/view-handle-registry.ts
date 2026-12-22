/**
 * Unified, resettable, `viewId`-keyed registry for mounted viewer / editor
 * capability facets (PDF handle, Markdown editor handle, selection line
 * resolver, and text-editor flush buffer).
 *
 * Each domain facade (`pdf-viewer-registry`, `markdown-editor-registry`,
 * `markdown-selection-lines-registry`, `text-editor-flush`) delegates storage
 * here so one view can register multiple capability facets without colliding
 * and teardown / tests can reset everything via `resetViewHandleRegistry()`.
 */

import type { PromptImage } from "@/lib/agent/api";
import type { SourceLineSpan } from "@/lib/markdown/selection-source-lines";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import type { PdfHighlight } from "@/lib/pdf/highlight/types";
import type { PdfLayoutKind } from "@/lib/pdf/layout/types";

/** Imperative surface consumed through the PDF viewer registry. */
export type PdfViewerHandle = {
	getHighlights: () => PdfHighlight[];
	scrollToHighlight: (id: string) => void;
	editComment: (id: string) => void;
	deleteHighlight: (id: string) => void;
	/** Jump to an ask pin and reopen its conversation card. */
	scrollToAsk: (id: string) => void;
	deleteAsk: (id: string) => void;
	/** Jump to a visual agent-trace pin and open its preview card. */
	scrollToVisualTrace: (id: string) => void;
	deleteVisualTrace: (id: string) => void;
	/** Toggle layout element selection (⌘.). */
	toggleElementSelection: () => void;
	/** Toggle the reading view between 原文 and 译文 (⌥A). */
	toggleLayoutTranslate: () => void;
	/** Run EmbedPDF layout analysis for figures / tables / formulas. */
	analyzeLayout: () => void;
	/** Jump to a layout region (0-based page) and focus its overlay. */
	scrollToLayoutRegion: (region: {
		id: string;
		pageIndex: number;
		bbox: PdfAskNormalizedRect;
		/** When set, paints the focus outline without a layout-store id lookup. */
		kind?: PdfLayoutKind;
	}) => void;
	/** Crop a normalized page region (for figure sidebar thumbnails). */
	renderRegion: (args: {
		pageIndex: number;
		bbox: PdfAskNormalizedRect;
		maxEdgePx?: number;
	}) => Promise<PromptImage | null>;
	/** Export the current PDF with embedded highlights/comments to a file. */
	exportAnnotatedPdf: () => Promise<void>;
};

/** Imperative surface for a mounted Markdown editor panel. */
export type MarkdownEditorHandle = {
	toggleSource: () => void;
	revealLine?: (line: number) => boolean;
	hasPendingSource: () => boolean;
	flushSource: () => Promise<boolean>;
	/** Force-save the rendered editor (not only source mode). */
	save: () => Promise<boolean>;
	/** True while the rendered document has unsaved changes. */
	isDirty: () => boolean;
	draft?: () => string;
	discard?: () => void;
};

export type TextEditorFlusher = () => Promise<boolean>;

export type TextEditorFlushHandle = {
	path: string;
	flush: TextEditorFlusher;
	isDirty?: () => boolean;
	draft?: () => string | null;
	reload?: (content: string) => void;
	discard?: () => void;
};

export type SelectionLinesResolver = () => SourceLineSpan | null;

export type ViewHandleKey = string | symbol;

export type ViewHandleEntry = {
	path?: string;
	pdf?: PdfViewerHandle;
	markdown?: MarkdownEditorHandle;
	selectionLines?: SelectionLinesResolver;
	flush?: TextEditorFlushHandle;
};

export type ViewHandleFacet = "pdf" | "markdown" | "selectionLines" | "flush";

const entries = new Map<ViewHandleKey, ViewHandleEntry>();
const facetListeners: Record<ViewHandleFacet, Set<() => void>> = {
	pdf: new Set(),
	markdown: new Set(),
	selectionLines: new Set(),
	flush: new Set(),
};

function emitFacet(facet: ViewHandleFacet): void {
	for (const listener of facetListeners[facet]) listener();
}

function isEmptyEntry(entry: ViewHandleEntry): boolean {
	return (
		entry.pdf === undefined &&
		entry.markdown === undefined &&
		entry.selectionLines === undefined &&
		entry.flush === undefined
	);
}

/** Subscribe to changes for a specific capability facet. */
export function subscribeViewHandleFacet(
	facet: ViewHandleFacet,
	listener: () => void,
): () => void {
	facetListeners[facet].add(listener);
	return () => {
		facetListeners[facet].delete(listener);
	};
}

/** Read the full capability entry for a `viewId` (if registered). */
export function getViewHandle(
	viewId: ViewHandleKey,
): ViewHandleEntry | undefined {
	return entries.get(viewId);
}

/** Iterate all registered `[viewId, entry]` pairs in insertion order. */
export function listViewHandles(): Array<[ViewHandleKey, ViewHandleEntry]> {
	return [...entries.entries()];
}

/**
 * Set or clear a single capability facet on `viewId`, preserving any sibling
 * facets registered on the same view. Deletes the entry once all facets are
 * cleared.
 */
export function setViewHandleFacet<K extends ViewHandleFacet>(
	viewId: ViewHandleKey,
	facet: K,
	value: ViewHandleEntry[K] | undefined,
	opts?: { path?: string },
): boolean {
	const existing = entries.get(viewId);
	const previous = existing?.[facet];
	if (value === undefined) {
		if (!existing || previous === undefined) return false;
		const next: ViewHandleEntry = { ...existing };
		delete next[facet];
		if (isEmptyEntry(next)) {
			entries.delete(viewId);
		} else {
			entries.set(viewId, next);
		}
		emitFacet(facet);
		return true;
	}

	const next: ViewHandleEntry = {
		...existing,
		...(opts?.path !== undefined ? { path: opts.path } : {}),
		[facet]: value,
	};
	entries.set(viewId, next);
	if (previous !== value) {
		emitFacet(facet);
		return true;
	}
	return false;
}

/**
 * Clear a capability facet only if the currently registered handle still
 * matches `expected` (protects against out-of-order unmount races).
 */
export function clearViewHandleFacetIfMatch<K extends ViewHandleFacet>(
	viewId: ViewHandleKey,
	facet: K,
	expected: NonNullable<ViewHandleEntry[K]>,
): boolean {
	const existing = entries.get(viewId);
	if (!existing || existing[facet] !== expected) return false;
	return setViewHandleFacet(viewId, facet, undefined);
}

/** Clear all registered view handles (window teardown / test isolation). */
export function resetViewHandleRegistry(): void {
	if (entries.size === 0) return;
	const hadFacet: Record<ViewHandleFacet, boolean> = {
		pdf: false,
		markdown: false,
		selectionLines: false,
		flush: false,
	};
	for (const entry of entries.values()) {
		if (entry.pdf !== undefined) hadFacet.pdf = true;
		if (entry.markdown !== undefined) hadFacet.markdown = true;
		if (entry.selectionLines !== undefined) hadFacet.selectionLines = true;
		if (entry.flush !== undefined) hadFacet.flush = true;
	}
	entries.clear();
	for (const facet of Object.keys(hadFacet) as ViewHandleFacet[]) {
		if (hadFacet[facet]) emitFacet(facet);
	}
}
