/**
 * Path the writing rail shortcuts act on. The reading tree keeps its own
 * selection; the writing rail marks the row the user last touched so ⌘X / ⌘V /
 * ⌘⌫ / ⌥⌘R / ⌥⌘T mean the same thing on both surfaces.
 */

import { createStore } from "zustand/vanilla";

export type WritingTreeTarget = {
	path: string;
	name: string;
	kind: "file" | "directory";
};

type WritingTreeState = {
	target: WritingTreeTarget | null;
	/** Written by the ⌘⌫ shortcut; the file list opens its confirm dialog. */
	deleteRequest: WritingTreeTarget | null;
	/** Bumped when a shortcut moves files so the file list reloads. */
	revision: number;
};

export const writingTreeStore = createStore<WritingTreeState>(() => ({
	target: null,
	deleteRequest: null,
	revision: 0,
}));

export function bumpWritingTreeRevision(): void {
	writingTreeStore.setState((state) => ({ revision: state.revision + 1 }));
}

/** Clear vault-scoped selection and pending delete confirmation on vault switch. */
export function clearWritingTreeVaultState(): void {
	writingTreeStore.setState((state) => ({
		target: null,
		deleteRequest: null,
		revision: state.revision,
	}));
}
