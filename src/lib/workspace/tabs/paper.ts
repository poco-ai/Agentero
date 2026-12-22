import { paperDirFromPath } from "@/lib/vault/paper-folders";
import { joinVaultPath } from "@/lib/vault/path";
import { findCanonicalTab } from "./model";
import type { DocTab } from "./types";

/**
 * Absolute paper directory for an open workspace tab (PDF body or NOTES companion).
 */
export function paperAbsFromWorkspaceTab(
	tab: DocTab | null,
	vaultPath: string | null,
	paperFolders?: string[] | null,
): string | null {
	if (!tab) return null;
	const root = vaultPath?.replace(/[\\/]+$/, "") ?? "";
	if (tab.paperMeta?.path && root) {
		return joinVaultPath(root, tab.paperMeta.path.replace(/\\/g, "/"));
	}
	if (tab.notesPath) {
		return tab.notesPath.replace(/\\/g, "/").replace(/\/NOTES\.md$/i, "");
	}
	const path = tab.path.replace(/\\/g, "/");
	if (/\/NOTES\.md$/i.test(path)) {
		return path.replace(/\/NOTES\.md$/i, "");
	}
	const fromTree = paperDirFromPath(path, paperFolders);
	if (fromTree) return fromTree;
	if (tab.mode === "pdf" || tab.kind === "paper") {
		return path.replace(/\/+$/, "");
	}
	return null;
}

/** PDF body tab id for a paper folder (where highlight store + viewer handle live). */
export function pdfTabIdForPaper(
	paperAbsPath: string,
	tabs: readonly DocTab[],
): string | null {
	return findCanonicalTab(tabs, paperAbsPath)?.id ?? null;
}
