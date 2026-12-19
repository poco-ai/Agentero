/**
 * Lets the selection-chat popover (DOM-driven) resolve Plate source line
 * numbers for the active Markdown surface without holding a React ref.
 *
 * Delegates storage to the unified {@link ViewHandleRegistry} keyed by
 * `viewId` (falling back to the normalized path key when omitted) so split
 * panes open on the same file never clobber each other, and path lookups
 * resolve the active/focused view first.
 */

import { normalizeRelPath } from "@/lib/core/path";
import type { SourceLineSpan } from "@/lib/markdown/selection-source-lines";
import { getActiveTabId } from "@/lib/workspace/store";
import {
	clearViewHandleFacetIfMatch,
	getViewHandle,
	listViewHandles,
	setViewHandleFacet,
	type ViewHandleKey,
} from "@/lib/workspace/view-handle-registry";

export type MarkdownSelectionLinesProvider = {
	resolve: () => SourceLineSpan | null;
};

function pathKey(path: string): string {
	return normalizeRelPath(path.trim());
}

function tryResolve(
	resolver: (() => SourceLineSpan | null) | undefined,
): SourceLineSpan | null {
	if (!resolver) return null;
	try {
		return resolver();
	} catch {
		return null;
	}
}

export function registerMarkdownSelectionLinesProvider(
	path: string,
	provider: MarkdownSelectionLinesProvider,
	viewId?: ViewHandleKey,
): () => void {
	const key = pathKey(path);
	if (!key) return () => {};
	const registrationKey: ViewHandleKey = viewId ?? key;
	const resolver = () => provider.resolve();
	setViewHandleFacet(registrationKey, "selectionLines", resolver, {
		path: key,
	});
	return () => {
		clearViewHandleFacetIfMatch(registrationKey, "selectionLines", resolver);
	};
}

export function resolveMarkdownSelectionLinesForPath(
	path: string,
): SourceLineSpan | null {
	const key = pathKey(path);
	if (!key) return null;

	// Prefer the active/focused workspace view when multiple split panes show
	// the same Markdown file.
	const activeViewId = getActiveTabId();
	if (activeViewId) {
		const activeEntry = getViewHandle(activeViewId);
		if (
			activeEntry?.selectionLines &&
			activeEntry.path &&
			pathKey(activeEntry.path) === key
		) {
			const span = tryResolve(activeEntry.selectionLines);
			if (span) return span;
		}
	}

	// Next, check direct path-keyed registration (when viewId was omitted).
	const direct = getViewHandle(key);
	if (direct?.selectionLines) {
		const span = tryResolve(direct.selectionLines);
		if (span) return span;
	}

	// Fall back to any other mounted pane registered for this path.
	for (const [id, entry] of listViewHandles()) {
		if (id === activeViewId || id === key) continue;
		if (!entry.selectionLines || !entry.path) continue;
		if (pathKey(entry.path) !== key) continue;
		const span = tryResolve(entry.selectionLines);
		if (span) return span;
	}

	return null;
}
