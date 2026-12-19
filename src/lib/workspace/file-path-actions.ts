/**
 * Path actions shared by the reading tree and the writing rail/tabs.
 * Reveal and terminal reject with a user-facing message so each surface can
 * present the failure inline or as a toast.
 */

import i18n from "@/i18n";
import { displayPath } from "@/lib/core/path";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { isTauri } from "@/lib/platform/tauri";
import { openInTerminal, revealInFileManager } from "@/lib/vault/reveal";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { broadcastAgentAttachContext } from "@/lib/workspace/agent/context-attach";

export function copyFilePath(path: string): void {
	void copyTextToClipboard(displayPath(path), {
		successMessage: i18n.t("sidebar:fileTree.copiedPath"),
		errorMessage: i18n.t("sidebar:fileTree.copyPathFailed"),
		successNotify: { duration: 2000 },
	});
}

export async function revealFilePath(path: string): Promise<void> {
	if (!isTauri()) {
		throw new Error(i18n.t("sidebar:fileTree.revealDesktopOnly"));
	}
	try {
		await revealInFileManager(path);
	} catch {
		throw new Error(i18n.t("sidebar:fileTree.revealFailed"));
	}
}

export async function openFilePathInTerminal(path: string): Promise<void> {
	if (!isTauri()) {
		throw new Error(i18n.t("sidebar:fileTree.openInTerminalDesktopOnly"));
	}
	try {
		await openInTerminal(path);
	} catch {
		throw new Error(i18n.t("sidebar:fileTree.openInTerminalFailed"));
	}
}

export function addFilePathToChat(path: string): void {
	broadcastAgentAttachContext([path]);
	presentAgentComposer();
}
