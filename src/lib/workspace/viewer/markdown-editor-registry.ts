/** Per-panel handles; two panes for the same file own separate surfaces. */

import {
	clearViewHandleFacetIfMatch,
	getViewHandle,
	listViewHandles,
	type MarkdownEditorHandle,
	setViewHandleFacet,
} from "@/lib/workspace/view-handle-registry";

export type { MarkdownEditorHandle };

export function registerMarkdownEditor(
	tabId: string,
	handle: MarkdownEditorHandle,
): () => void {
	setViewHandleFacet(tabId, "markdown", handle);
	return () => {
		clearViewHandleFacetIfMatch(tabId, "markdown", handle);
	};
}

export function markdownEditorFor(
	tabId: string | null | undefined,
): MarkdownEditorHandle | undefined {
	return tabId ? getViewHandle(tabId)?.markdown : undefined;
}

/** Registered tab ids, in registration order (oldest first). */
export function markdownEditorIds(): string[] {
	const ids: string[] = [];
	for (const [id, entry] of listViewHandles()) {
		if (typeof id === "string" && entry.markdown) ids.push(id);
	}
	return ids;
}
