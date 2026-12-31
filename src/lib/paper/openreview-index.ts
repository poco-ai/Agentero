import { createStore } from "zustand/vanilla";
import { matchesVault } from "@/lib/core/path";
import {
	paperForum,
	type ReviewCandidate,
	type ReviewSummary,
	reviewListing,
} from "@/lib/paper/openreview-discovery";
import type { PaperMetadata } from "@/lib/paper/types";

// Session-local projections only. The authoritative cache lives in each
// paper directory. Never reuse a result for a replacement at the same path.
type Entry = {
	key: string;
	summary?: ReviewSummary;
	candidates?: ReviewCandidate[];
};
type Index = { vaultPath: string | null; rows: ReadonlyMap<string, Entry> };
export const openReviewIndex = createStore<Index>(() => ({
	vaultPath: null,
	rows: new Map(),
}));

export function clearOpenReviewIndex() {
	openReviewIndex.setState({ vaultPath: null, rows: new Map() });
}

export function reviewKey(paper: PaperMetadata, url = paperForum(paper)) {
	return [paper.id, paper.added_at, paper.title, url].join("\0");
}

export function paperReviewListing(
	index: Index,
	vaultPath: string | null,
	paper: PaperMetadata,
) {
	const url = paperForum(paper);
	const entry = matchesVault(vaultPath, index.vaultPath)
		? index.rows.get(paper.path)
		: undefined;
	const same = entry?.key === reviewKey(paper, url) ? entry : undefined;
	return {
		...reviewListing(url, same?.summary, paper.publication, paper.year),
		candidates: url ? undefined : same?.candidates,
	};
}

export function publishPaperReviews(
	vaultPath: string,
	paper: PaperMetadata,
	data: Pick<Entry, "summary" | "candidates">,
) {
	const url = paperForum(paper);
	if (
		!paper.path ||
		(data.summary && data.summary.url !== url) ||
		(data.candidates && url)
	)
		return;
	const index = openReviewIndex.getState();
	const rows = new Map(
		matchesVault(vaultPath, index.vaultPath) ? index.rows : [],
	);
	rows.set(paper.path, { key: reviewKey(paper, url), ...data });
	openReviewIndex.setState({ vaultPath, rows });
}

/** A read started before a refresh or revocation must not supersede it. */
export function publishCachedReviews(
	vaultPath: string,
	pending: Map<string, PaperMetadata>,
	summaries: Array<ReviewSummary & { path: string }>,
	before: Index,
) {
	const index = openReviewIndex.getState();
	const rows = new Map(
		matchesVault(vaultPath, index.vaultPath) ? index.rows : [],
	);
	let changed = false;
	for (const { path, ...summary } of summaries) {
		const paper = pending.get(path);
		if (
			!paper ||
			paperForum(paper) !== summary.url ||
			rows.get(path) !== before.rows.get(path)
		)
			continue;
		const key = reviewKey(paper, summary.url);
		const previous = rows.get(path);
		if (
			previous?.key === key &&
			(previous.summary?.fetchedAt ?? "") >= summary.fetchedAt
		)
			continue;
		rows.set(path, { key, summary });
		changed = true;
	}
	if (changed) openReviewIndex.setState({ vaultPath, rows });
}
