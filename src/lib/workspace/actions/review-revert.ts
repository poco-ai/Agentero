import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { basenameOf } from "@/lib/core/path";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError, notifyUndo } from "@/lib/platform/notify";
import { vaultReviewGetDiff } from "@/lib/review/api";
import { refreshVaultReview } from "@/lib/review/store";
import { writeVaultFile } from "@/lib/vault";
import { joinVaultPath } from "@/lib/vault/path";
import { refreshTree } from "@/lib/vault/store";
import { applyDiskChange } from "@/lib/workspace/persistence";

function offerUndo(message: string, undo: () => Promise<void>) {
	notifyUndo(message, {
		actionLabel: i18n.t("app:reviewDiff.undo"),
		onAction: () => {
			void undo().catch((error) => notifyError(errorText(error)));
		},
	});
}

async function trashFile(vaultPath: string, relPath: string, fallback: string) {
	await callCommand(() => commands.pathTrash({ vaultPath, rels: [relPath] }), {
		fallback,
	});
	await refreshTree(vaultPath);
	await refreshVaultReview(vaultPath);
}

async function replaceContent(
	vaultPath: string,
	absPath: string,
	text: string,
) {
	await writeVaultFile(absPath, text);
	await applyDiskChange(absPath);
	await refreshVaultReview(vaultPath);
}

export async function revertReviewFile(
	vaultPath: string,
	relPath: string,
): Promise<boolean> {
	try {
		const diff = await vaultReviewGetDiff(vaultPath, relPath);
		if (!diff) return false;
		const { relPath: path, beforeText, afterText, status } = diff;
		const absPath = joinVaultPath(vaultPath, path);
		const name = basenameOf(path);
		const message = i18n.t("app:reviewDiff.revertedFile", { name });

		if (status === "added") {
			await trashFile(vaultPath, path, "Failed to revert added file");
			offerUndo(message, async () => {
				await writeVaultFile(absPath, afterText);
				await refreshTree(vaultPath);
				await refreshVaultReview(vaultPath);
			});
		} else if (status === "deleted") {
			await writeVaultFile(absPath, beforeText);
			await applyDiskChange(absPath);
			await refreshTree(vaultPath);
			await refreshVaultReview(vaultPath);
			offerUndo(message, () =>
				trashFile(vaultPath, path, "Failed to restore deletion"),
			);
		} else {
			await replaceContent(vaultPath, absPath, beforeText);
			offerUndo(message, () => replaceContent(vaultPath, absPath, afterText));
		}
		return true;
	} catch (error) {
		notifyError(errorText(error));
		return false;
	}
}

export async function revertReviewHunk(
	vaultPath: string,
	relPath: string,
	previousDiskContent: string,
	nextDiskContent: string,
): Promise<boolean> {
	try {
		const absPath = joinVaultPath(vaultPath, relPath);
		const name = basenameOf(relPath);
		await replaceContent(vaultPath, absPath, nextDiskContent);
		offerUndo(i18n.t("app:reviewDiff.revertedHunk", { name }), () =>
			replaceContent(vaultPath, absPath, previousDiskContent),
		);
		return true;
	} catch (error) {
		notifyError(errorText(error));
		return false;
	}
}
