/**
 * Rename an extra note of a paper folder from its tab or the notes switcher.
 * The tree rename path (`confirmRenamePath`) already moves the file, repairs
 * wiki links and remaps open panels; this only keeps the extension the note
 * had and refreshes the derived tab title.
 */

import { createStore } from "zustand/vanilla";
import i18n from "@/i18n";
import { notifyError } from "@/lib/core/notify";
import { basenameOf, dirnameOf, joinPath } from "@/lib/core/path";
import { hasVaultFileExtension, isValidVaultEntryName } from "@/lib/vault";
import { confirmRenamePath } from "@/lib/vault/actions";
import { isMainPaperNote } from "@/lib/workspace/paper-notes";
import { getTabs, setTabs } from "@/lib/workspace/store";
import { normalizeTabPath, paperNotePaneTitle } from "@/lib/workspace/tabs";

/** One-shot request to start inline renaming on a panel (context menu entry). */
export const noteRenameRequest = createStore<{ panelId: string | null }>(
	() => ({ panelId: null }),
);

export function requestNoteRename(panelId: string): void {
	noteRenameRequest.setState({ panelId });
}

/** Current tab-style name of a note (no `.md`), used to seed the input. */
export function paperNoteRenameSeed(path: string): string {
	return basenameOf(path).replace(/\.md$/i, "");
}

/**
 * Rename the note file at `path` to `nextTitle`. A typed name without an
 * extension keeps the note's current one, so the tree never folderizes it.
 * A rejected rename throws so the caller can keep its input open.
 */
export async function renamePaperNote(
	path: string,
	nextTitle: string,
): Promise<void> {
	if (isMainPaperNote(path)) return;
	const trimmed = nextTitle.trim();
	if (!trimmed) return;
	const current = basenameOf(path);
	const dot = current.lastIndexOf(".");
	const extension = dot > 0 ? current.slice(dot) : "";
	const nextName = hasVaultFileExtension(trimmed)
		? trimmed
		: `${trimmed}${extension}`;
	if (nextName === current) return;
	// Reject here: the tree rename reports an invalid name without throwing, and
	// the title sync below would then point at a file that was never written.
	if (!isValidVaultEntryName(nextName)) {
		notifyError(i18n.t("sidebar:fileTree.invalidName"));
		return;
	}

	await confirmRenamePath(path, nextName);

	// The move remaps panel paths but not the title derived from the basename.
	const renamed = joinPath(dirnameOf(path), nextName);
	const key = normalizeTabPath(renamed);
	setTabs(
		getTabs().map((tab) =>
			normalizeTabPath(tab.path) === key
				? {
						...tab,
						title: paperNotePaneTitle(renamed, tab.notesPath, tab.paperMeta),
					}
				: tab,
		),
	);
}
