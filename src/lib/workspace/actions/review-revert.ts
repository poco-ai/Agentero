import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { basenameOf } from "@/lib/core/path";
import { notifyError, notifyUndo } from "@/lib/platform/notify";
import {
	type ReviewVersion,
	vaultReviewGetDiff,
	vaultReviewReplace,
} from "@/lib/review/api";
import { refreshVaultReview } from "@/lib/review/store";
import { joinVaultPath } from "@/lib/vault/path";
import { refreshTree } from "@/lib/vault/store";
import { applyDiskChange } from "@/lib/workspace/persistence";

async function revert(
	vaultPath: string,
	relPath: string,
	expected?: ReviewVersion,
	hunk?: { previous: string; next: string },
): Promise<boolean> {
	try {
		const diff = await vaultReviewGetDiff(vaultPath, relPath);
		if (
			!diff?.isPending ||
			(expected &&
				(diff.beforeSnapshotId !== expected.beforeSnapshotId ||
					diff.afterSnapshotId !== expected.afterSnapshotId)) ||
			(hunk && diff.afterText !== hunk.previous)
		) {
			notifyError(i18n.t("app:reviewDiff.changed"));
			return false;
		}
		const previous = diff.status === "deleted" ? null : diff.afterText;
		const next = hunk
			? hunk.next
			: diff.status === "added"
				? null
				: diff.beforeText;
		const replace = async (version: ReviewVersion, text: string | null) => {
			const result = await vaultReviewReplace(
				vaultPath,
				relPath,
				version,
				text,
			);
			if (text !== null)
				await applyDiskChange(joinVaultPath(vaultPath, relPath));
			if (previous === null || next === null) await refreshTree(vaultPath);
			await refreshVaultReview(vaultPath);
			return result;
		};
		const reverted = await replace(diff, next);
		const message = i18n.t(
			hunk ? "app:reviewDiff.revertedHunk" : "app:reviewDiff.revertedFile",
			{ name: basenameOf(relPath) },
		);
		notifyUndo(message, {
			actionLabel: i18n.t("app:reviewDiff.undo"),
			onAction: () => {
				void replace(reverted, previous).catch((error) =>
					notifyError(errorText(error)),
				);
			},
		});
		return true;
	} catch (error) {
		notifyError(errorText(error));
		return false;
	}
}

export function revertReviewFile(
	vaultPath: string,
	relPath: string,
	expected?: ReviewVersion,
) {
	return revert(vaultPath, relPath, expected);
}

export function revertReviewHunk(
	vaultPath: string,
	relPath: string,
	previous: string,
	next: string,
	expected?: ReviewVersion,
) {
	return revert(vaultPath, relPath, expected, { previous, next });
}
