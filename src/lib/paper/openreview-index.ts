import { createStore } from "zustand/vanilla";
import { matchesVault } from "@/lib/core/path";
import {
	paperForum,
	type ReviewCandidate,
	type ReviewProblem,
	type ReviewSummary,
	reviewListing,
} from "@/lib/paper/openreview-discovery";
import type { PaperMetadata } from "@/lib/paper/types";

// Session-local projections only. The authoritative cache lives in each
// paper directory. Never reuse a result for a replacement at the same path.
type Entry = {
	key: string;
	summary?: ReviewSummary;
	persisted?: boolean;
	problem?: ReviewProblem;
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
		problem: same?.problem,
	};
}

export function publishPaperReviews(
	vaultPath: string,
	paper: PaperMetadata,
	data: Omit<Entry, "key">,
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
	const key = reviewKey(paper, url);
	const previous = rows.get(paper.path);
	// A transient network failure does not invalidate a prior public answer.
	if (
		(data.problem === "failed" || data.problem === "rateLimited") &&
		previous?.key === key &&
		previous.summary
	)
		return;
	rows.set(paper.path, { key, ...data });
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
	const found = new Map(
		summaries.map(({ path, ...summary }) => [path, summary]),
	);
	let changed = false;
	for (const [path, paper] of pending) {
		const previous = rows.get(path);
		if (previous !== before.rows.get(path)) continue;
		const url = paperForum(paper);
		const key = reviewKey(paper, url);
		const summary = found.get(path);
		if (!summary || summary.url !== url) {
			// An expired or revoked file must disappear on the next read.
			// Leave live results alone when the paper was read-only.
			if (previous?.key === key && previous.persisted) {
				rows.delete(path);
				changed = true;
			}
			continue;
		}
		if (previous?.key === key && previous.summary) {
			if (previous.summary.fetchedAt > summary.fetchedAt) continue;
			if (
				previous.persisted &&
				previous.summary.fetchedAt === summary.fetchedAt
			)
				continue;
		}
		rows.set(path, { key, summary, persisted: true });
		changed = true;
	}
	if (changed) openReviewIndex.setState({ vaultPath, rows });
}
