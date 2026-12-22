/**
 * Live outline of the active TeX editor. The editor publishes; the sidebar
 * panel only reads. Kept next to the TeX domain stores so workspace UI does
 * not import the CodeMirror chunk.
 */

import { createStore } from "zustand/vanilla";
import type { TexOutlineItem } from "@/lib/tex/outline";
import { normalizePathKey } from "@/lib/vault/path";

export type TexOutlineSnapshot = {
	path: string;
	items: TexOutlineItem[];
	cursorLine: number;
	rootPath?: string;
};

type TexOutlineState = {
	snapshot: TexOutlineSnapshot | null;
};

export const texOutlineStore = createStore<TexOutlineState>(() => ({
	snapshot: null,
}));

const owners = new Map<string, symbol>();

/**
 * The active editor owns the snapshot for `path`. A later bind (split pane
 * becoming active) replaces the owner; the previous unbind does not clear
 * the new snapshot.
 */
export function bindTexOutline(path: string): {
	publish: (
		items: TexOutlineItem[],
		cursorLine: number,
		rootPath?: string,
	) => void;
	unbind: () => void;
} {
	const key = normalizePathKey(path);
	const token = Symbol(key);
	owners.set(key, token);
	return {
		publish(items, cursorLine, rootPath) {
			if (owners.get(key) !== token) return;
			texOutlineStore.setState({
				snapshot: {
					path: key,
					items,
					cursorLine,
					...(rootPath ? { rootPath } : {}),
				},
			});
		},
		unbind() {
			if (owners.get(key) !== token) return;
			owners.delete(key);
			const current = texOutlineStore.getState().snapshot;
			if (current?.path === key) {
				texOutlineStore.setState({ snapshot: null });
			}
		},
	};
}
