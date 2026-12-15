/**
 * Open the target behind a composer mention chip.
 *
 * Clicking a chip navigates in the right rail: Vault files open or activate
 * their document tab, plain folders open or activate the file browser tab,
 * and plaza entries open the matching Plaza source. Removal is never a click —
 * it lives on the hover card or on Backspace in the editor.
 */

import { isPlazaMentionPath } from "@/lib/agent/plaza-mention";
import { openPlazaMentionPath } from "@/lib/plaza/mention-open";
import { openOrActivateSidebarTarget } from "@/lib/shell/sidebar-tabs";
import { getVaultPath } from "@/lib/vault/store";
import { sidebarFileTarget } from "@/lib/workspace/sidebar-files";

export function openMentionTarget(path: string | null | undefined): void {
	const trimmed = path?.trim() ?? "";
	if (!trimmed) return;
	if (isPlazaMentionPath(trimmed)) {
		openPlazaMentionPath(trimmed);
		return;
	}
	const vaultPath = getVaultPath();
	if (!vaultPath) return;
	const target = sidebarFileTarget(vaultPath, trimmed);
	if (target) {
		void openOrActivateSidebarTarget(target);
		return;
	}
	void openOrActivateSidebarTarget({ kind: "files" });
}
