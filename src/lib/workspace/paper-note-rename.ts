/**
 * Rename an extra note of a paper folder from its tab or the notes switcher.
 * The tree rename path (`confirmRenamePath`) already moves the file, repairs
 * wiki links and remaps open panels and their titles. This preserves the
 * Markdown file type of Markdown notes.
 */

import { createStore } from "zustand/vanilla";
import i18n from "@/i18n";
import { basenameOf } from "@/lib/core/path";
import { notifyError } from "@/lib/platform/notify";
import { hasVaultFileExtension, isValidVaultEntryName } from "@/lib/vault";
import { isMarkdownPath } from "@/lib/vault/path-kinds";
import { isMainPaperNote } from "@/lib/workspace/paper-notes";
import { confirmRenamePath } from "@/lib/workspace/vault-actions";

/** One-shot request to start inline renaming on a panel (context menu entry). */
export const noteRenameRequest = createStore<{ panelId: string | null }>(
	() => ({ panelId: null }),
);

export function requestNoteRename(panelId: string): void {
	noteRenameRequest.setState({ panelId });
}

export function clearNoteRenameRequest(): void {
	noteRenameRequest.setState({ panelId: null });
}

/** Current tab-style name of a note (no `.md`), used to seed the input. */
export function paperNoteRenameSeed(path: string): string {
	return basenameOf(path).replace(/\.md$/i, "");
}

/**
 * Rename the note file at `path` to `nextTitle`. A typed name without an
 * extension keeps the note's current one, so the tree never folderizes it.
 * Markdown notes stay Markdown so an open sidebar tab can be restored.
 * A rejected move or file type change leaves the input open for correction.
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
	if (!isValidVaultEntryName(nextName)) {
		notifyError(i18n.t("sidebar:fileTree.invalidName"));
		return;
	}

	if (isMarkdownPath(current) && !isMarkdownPath(nextName)) {
		const message = i18n.t("app:tabs.renameNoteMarkdownOnly");
		notifyError(message);
		throw new Error(message);
	}

	await confirmRenamePath(path, nextName);
}
