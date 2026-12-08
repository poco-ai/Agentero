import { normalizeTabPath } from "@/lib/workspace/tabs";

export type TextEditorFlusher = () => Promise<boolean>;
type Participant = {
	path: string;
	flush: TextEditorFlusher;
	isDirty?: () => boolean;
	draft?: () => string | null;
	reload?: (content: string) => void;
	discard?: () => void;
};

// A resource can have several independent buffers. Mount identity, not path,
// determines which registration an unmount can release.
const editors = new Map<string | symbol, Participant>();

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
	const entry = {
		path: normalizeTabPath(path),
		flush,
		isDirty: buffer?.isDirty,
		draft: buffer?.draft,
		reload: buffer?.restore,
		discard: buffer?.discard,
	};
	editors.set(viewId, entry);
	return () => {
		if (editors.get(viewId) === entry) editors.delete(viewId);
	};
}

export function textEditorIds() {
	return [...editors.keys()].filter((id) => typeof id === "string");
}

export function textEditorFor(viewId: string) {
	return editors.get(viewId);
}

async function flushResource(group: Participant[]): Promise<boolean> {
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
	return flushResource(
		[...editors.values()].filter((entry) => entry.path === key),
	);
}

/** Unrelated files can save concurrently, including during a multi-file build. */
export async function flushAllTextEditors(): Promise<boolean> {
	const groups = new Map<string, Participant[]>();
	for (const entry of editors.values()) {
		const group = groups.get(entry.path);
		if (group) group.push(entry);
		else groups.set(entry.path, [entry]);
	}
	return (await Promise.all([...groups.values()].map(flushResource))).every(
		Boolean,
	);
}
