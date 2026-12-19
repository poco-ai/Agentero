/**
 * Open the target behind a mention chip.
 *
 * Clicking a chip navigates in the right rail: Vault files open or activate
 * their preview tab, paper folders resolve to their PDF preview, plain folders
 * open or activate the file browser focused on that folder, and plaza entries
 * open the matching Plaza source. Removal is never a click — it lives on the
 * hover card or on Backspace in the editor.
 */

import i18n from "@/i18n";
import {
	isDirectoryContextPath,
	toPathSet,
} from "@/lib/agent/context-path-icon";
import { isPlazaMentionPath } from "@/lib/agent/plaza-mention";
import { errorText } from "@/lib/core/error";
import { matchesVault } from "@/lib/core/path";
import { notifyError } from "@/lib/platform/notify";
import { getVaultPath, vaultStore } from "@/lib/vault/store";
import { openPlazaMentionPath } from "@/lib/workspace/actions/plaza-mention";
import {
	readSidebarFile,
	sidebarFileTarget,
	sidebarPaperPdf,
	sidebarVaultRelative,
} from "@/lib/workspace/sidebar-files";
import {
	focusSidebarFilesPath,
	openOrActivateSidebarTarget,
} from "@/lib/workspace/sidebar-tabs";

export function openMentionTarget(path: string | null | undefined): void {
	void openMentionTargetAsync(path);
}

async function openMentionTargetAsync(
	path: string | null | undefined,
): Promise<void> {
	const trimmed = path?.trim() ?? "";
	if (!trimmed) return;
	if (isPlazaMentionPath(trimmed)) {
		openPlazaMentionPath(trimmed);
		return;
	}
	const vaultPath = getVaultPath();
	if (!vaultPath) return;
	try {
		const isDirectory = isDirectoryContextPath(
			trimmed,
			toPathSet(vaultStore.getState().vaultDirPaths),
		);
		let target = sidebarFileTarget(vaultPath, trimmed);
		if (!target && isDirectory) {
			// A paper folder opens its canonical PDF preview, matching the file
			// tree's folder click behavior.
			target = await sidebarPaperPdf(vaultPath, trimmed);
		}
		if (target) {
			const file = await readSidebarFile(vaultPath, target);
			if (!matchesVault(getVaultPath(), vaultPath)) return;
			await openOrActivateSidebarTarget(target, { file });
			return;
		}
		if (isDirectory) {
			await openOrActivateSidebarTarget({ kind: "files" });
			const relative = sidebarVaultRelative(vaultPath, trimmed);
			if (relative) focusSidebarFilesPath(relative);
			return;
		}
		notifyError(i18n.t("app:sidebarTabs.unsupportedFile"));
	} catch (error) {
		if (matchesVault(getVaultPath(), vaultPath)) notifyError(errorText(error));
	}
}
