/**
 * Thin typed IPC wrappers for vault-external baseline snapshots and diff review.
 * Kept as a leaf module (no workspace/store imports) so `persistence.ts` can
 * notify user saves without introducing circular dependencies.
 */

import {
	type ConfirmedReviewChange,
	commands,
	type ReviewChangeStatus,
	type ReviewFileChange,
	type ReviewFileDiff,
	type ReviewSummary,
} from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";

export type {
	ConfirmedReviewChange,
	ReviewChangeStatus,
	ReviewFileChange,
	ReviewFileDiff,
	ReviewSummary,
};

function canUseLocalReview(
	vaultPath: string | null | undefined,
): vaultPath is string {
	return Boolean(vaultPath && isTauri() && !isRemoteVaultHandle(vaultPath));
}

export async function vaultReviewInit(
	vaultPath: string,
): Promise<ReviewSummary | null> {
	if (!canUseLocalReview(vaultPath)) return null;
	return callCommand(() => commands.vaultReviewInit(vaultPath), {
		fallback: "Failed to initialize vault review baselines",
	});
}

export async function vaultReviewList(
	vaultPath: string,
): Promise<ReviewSummary | null> {
	if (!canUseLocalReview(vaultPath)) return null;
	return callCommand(() => commands.vaultReviewList(vaultPath), {
		fallback: "Failed to list vault changes",
	});
}

export async function vaultReviewGetDiff(
	vaultPath: string,
	relPath: string,
	opts?: {
		beforeSnapshotId?: string | null;
		afterSnapshotId?: string | null;
	},
): Promise<ReviewFileDiff | null> {
	if (!canUseLocalReview(vaultPath)) return null;
	return callCommand(
		() =>
			commands.vaultReviewGetDiff(
				vaultPath,
				relPath,
				opts?.beforeSnapshotId ?? null,
				opts?.afterSnapshotId ?? null,
			),
		{ fallback: "Failed to load file diff" },
	);
}

export async function vaultReviewAccept(
	vaultPath: string,
	relPaths: string[],
	acceptAll = false,
): Promise<ReviewSummary | null> {
	if (!canUseLocalReview(vaultPath)) return null;
	return callCommand(
		() => commands.vaultReviewAccept(vaultPath, relPaths, acceptAll),
		{ fallback: "Failed to accept changes" },
	);
}

export async function vaultReviewSetBaseline(
	vaultPath: string,
	relPath: string,
	baselineText: string,
): Promise<ReviewSummary | null> {
	if (!canUseLocalReview(vaultPath)) return null;
	return callCommand(
		() => commands.vaultReviewSetBaseline(vaultPath, relPath, baselineText),
		{ fallback: "Failed to update file baseline" },
	);
}

export async function vaultReviewReadSnapshot(
	vaultPath: string,
	snapshotId: string,
): Promise<string | null> {
	if (!canUseLocalReview(vaultPath)) return null;
	return callCommand(
		() => commands.vaultReviewReadSnapshot(vaultPath, snapshotId),
		{ fallback: "Failed to read snapshot" },
	);
}

/**
 * Notify the review baseline store after a user editor save succeeds.
 * Never throws or blocks the save pipeline.
 */
export function noteUserSaveBaseline(
	vaultPath: string | null | undefined,
	absPath: string,
	content: string,
	previousSaved?: string,
): void {
	if (!canUseLocalReview(vaultPath)) return;
	void callCommand(
		() =>
			commands.vaultReviewNoteUserSave(
				vaultPath,
				absPath,
				content,
				previousSaved ?? null,
			),
		{ fallback: "Failed to note user save baseline" },
	).catch(() => undefined);
}
