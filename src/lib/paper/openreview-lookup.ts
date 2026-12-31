import { commands } from "@/generated/bindings";
import { matchesVault } from "@/lib/core/path";
import {
	paperForum,
	type ReviewProblem,
} from "@/lib/paper/openreview-discovery";
import {
	openReviewIndex,
	publishCachedReviews,
	reviewKey,
} from "@/lib/paper/openreview-index";
import type { PaperMetadata } from "@/lib/paper/types";
import { type ApiError, callCommand } from "@/lib/platform/ipc";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { currentVaultSession } from "@/lib/vault/store";

export type ReviewQuery = { term: string; byAuthor: boolean; group: string };

export function searchOpenReview(
	{ term, byAuthor, group }: ReviewQuery,
	offset = 0,
) {
	return callCommand(() =>
		commands.paperOpenreviewSearch(term.trim(), byAuthor, group.trim(), offset),
	);
}

// Only a held local vault may retain a preview until a folder is chosen.
// A null path gives the request no write destination.
export function reviewReadTarget(
	vaultPath: string | null,
	paper?: PaperMetadata | null,
) {
	if (!vaultPath || isRemoteVaultHandle(vaultPath) || (paper && !paper.path))
		return null;
	return { vaultPath, path: paper?.path ?? null };
}

// Listing or switching folders must never initiate a network request.
export async function readReviewSummaries(
	vaultPath: string | null,
	papers: readonly PaperMetadata[],
	signal: AbortSignal,
	refresh = false,
) {
	const session = currentVaultSession();
	if (
		!vaultPath ||
		isRemoteVaultHandle(vaultPath) ||
		!matchesVault(vaultPath, session.vaultPath)
	)
		return;
	const before = openReviewIndex.getState();
	const linked = papers.filter((paper) => {
		const url = paperForum(paper);
		if (!paper.path || !url) return false;
		if (refresh) return true;
		const previous = matchesVault(vaultPath, before.vaultPath)
			? before.rows.get(paper.path)
			: undefined;
		return !previous?.summary || previous.key !== reviewKey(paper, url);
	});
	const stale = () => signal.aborted || !session.isActive();
	for (let i = 0; i < linked.length && !stale(); i += 128) {
		const pending = new Map(linked.slice(i, i + 128).map((p) => [p.path, p]));
		try {
			const summaries = await callCommand(() =>
				commands.paperOpenreviewSummaries(vaultPath, [...pending.keys()]),
			);
			if (!stale()) publishCachedReviews(vaultPath, pending, summaries, before);
		} catch {
			// Optional, local-only hint. The explicit reader still reports errors.
		}
	}
}

export function reviewFailure(error: unknown): ReviewProblem {
	switch ((error as ApiError)?.code) {
		case "openreview_verification_required":
			return "verification";
		case "openreview_access_required":
			return "accessRequired";
		case "openreview_not_public":
			return "notPublic";
		case "openreview_rate_limited":
			return "rateLimited";
		default:
			return "failed";
	}
}
