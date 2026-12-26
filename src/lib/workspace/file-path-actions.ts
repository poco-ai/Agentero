/**
 * Path actions shared by the reading tree and the writing rail/tabs.
 * Reveal and terminal reject with a user-facing message so each surface can
 * present the failure inline or as a toast.
 */

import i18n from "@/i18n";
import { basenameOf, displayPath } from "@/lib/core/path";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyAction } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { papersAndPdfsInFolder } from "@/lib/vault/paper-folders";
import { treeFindNode } from "@/lib/vault/path";
import { openInTerminal, revealInFileManager } from "@/lib/vault/reveal";
import { vaultStore } from "@/lib/vault/store";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { broadcastAgentAttachContext } from "@/lib/workspace/agent/context-attach";

/** A folder with more papers than this asks before attaching each one. */
const FOLDER_CHAT_PAPER_LIMIT = 20;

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

/**
 * Attach a path to the chat. A folder under `papers/` also attaches each paper
 * and loose PDF below it, next to the folder itself.
 */
export function addFilePathToChat(path: string): void {
	const { tree, paperFolders } = vaultStore.getState();
	const node = treeFindNode(tree, path);
	const papers = node ? papersAndPdfsInFolder(node, paperFolders) : [];
	const attachAll = papers.length <= FOLDER_CHAT_PAPER_LIMIT;
	broadcastAgentAttachContext(attachAll ? [path, ...papers] : [path]);
	presentAgentComposer();
	if (attachAll) return;
	notifyAction(
		i18n.t("sidebar:fileTree.addFolderPapersToChat", {
			count: papers.length,
			name: node?.name || basenameOf(path),
		}),
		{
			actionLabel: i18n.t("sidebar:fileTree.addAllToChat"),
			onAction: () => {
				broadcastAgentAttachContext(papers);
				presentAgentComposer();
			},
		},
	);
}
