import { normalizeTabPath } from "@/lib/workspace/tabs";
import {
	clearViewHandleFacetIfMatch,
	getViewHandle,
	listViewHandles,
	setViewHandleFacet,
	type TextEditorFlusher,
	type TextEditorFlushHandle,
} from "@/lib/workspace/view-handle-registry";

export type { TextEditorFlusher };

export function registerTextEditorFlusher(
	path: string,
	flush: TextEditorFlusher,
	viewId: string | symbol = Symbol(),
	buffer?: {
		isDirty: () => boolean;
		draft: () => string | null;
		restore: (content: string) => void;
		discard: () => void;
	},
): () => void {
	const entry: TextEditorFlushHandle = {
		path: normalizeTabPath(path),
		flush,
		isDirty: buffer?.isDirty,
		draft: buffer?.draft,
		reload: buffer?.restore,
		discard: buffer?.discard,
	};
	setViewHandleFacet(viewId, "flush", entry);
	return () => {
		clearViewHandleFacetIfMatch(viewId, "flush", entry);
	};
}

export function textEditorIds(): string[] {
	const ids: string[] = [];
	for (const [id, entry] of listViewHandles()) {
		if (typeof id === "string" && entry.flush) ids.push(id);
	}
	return ids;
}

export function textEditorFor(
	viewId: string,
): TextEditorFlushHandle | undefined {
	return getViewHandle(viewId)?.flush;
}

async function flushResource(group: TextEditorFlushHandle[]): Promise<boolean> {
	// Each write checks its own disk baseline. Never race two drafts through
	// the same resource, or report success while a newer edit is pending.
	try {
		for (const entry of group) {
			if (!(await entry.flush())) return false;
		}
		return !group.some((entry) => entry.isDirty?.());
	} catch {
		return false;
	}
}

export function flushTextEditorFor(path: string): Promise<boolean> {
	const key = normalizeTabPath(path);
	const matching: TextEditorFlushHandle[] = [];
	for (const [, entry] of listViewHandles()) {
		if (entry.flush && entry.flush.path === key) {
			matching.push(entry.flush);
		}
	}
	return flushResource(matching);
}

/** Unrelated files can save concurrently, including during a multi-file build. */
export async function flushAllTextEditors(): Promise<boolean> {
	const groups = new Map<string, TextEditorFlushHandle[]>();
	for (const [, entry] of listViewHandles()) {
		if (!entry.flush) continue;
		const group = groups.get(entry.flush.path);
		if (group) group.push(entry.flush);
		else groups.set(entry.flush.path, [entry.flush]);
	}
	return (await Promise.all([...groups.values()].map(flushResource))).every(
		Boolean,
	);
}
