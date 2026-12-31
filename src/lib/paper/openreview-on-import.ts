import { libraryStore } from "@/lib/paper/library-store";
import {
	canCheckOpenReview,
	checkPaperReviews,
} from "@/lib/paper/openreview-backfill";
import {
	onReviewImportPreference,
	reviewOnImportSince,
} from "@/lib/paper/openreview-preferences";
import type { PaperMetadata } from "@/lib/paper/types";
import { currentVaultSession } from "@/lib/vault/store";

// arXiv, Zotero and local imports converge in the catalog. In particular,
// a dropped PDF may get a new id and folder when recognition finishes.
// Never query its filename while waiting for a real title.
function eligible(paper: PaperMetadata, since: number) {
	return (
		Date.parse(paper.added_at) >= since &&
		paper.status !== "failed" &&
		paper.meta_source !== "local" &&
		canCheckOpenReview(paper)
	);
}

export function watchOpenReviewImports(vaultPath: string) {
	let stop: (() => void) | undefined;
	const sync = () => {
		stop?.();
		stop = reviewOnImportSince(vaultPath) ? watchCatalog(vaultPath) : undefined;
	};
	const off = onReviewImportPreference(vaultPath, sync);
	sync();
	return () => {
		off();
		stop?.();
	};
}

function watchCatalog(vaultPath: string) {
	const session = currentVaultSession();
	const opened = Date.now();
	const seen = new Set<string>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	function flush() {
		timer = undefined;
		const enabled = reviewOnImportSince(vaultPath);
		if (!session.isActive() || !enabled) return;
		const since = Math.max(opened, enabled);
		const targets = libraryStore.getState().papers.filter((paper) => {
			const key = `${paper.added_at}\0${paper.id}`;
			if (seen.has(key) || !eligible(paper, since)) return false;
			seen.add(key);
			return true;
		});
		if (targets.length) void checkPaperReviews(vaultPath, targets, true);
	}
	const unsubscribe = libraryStore.subscribe((next, prev) => {
		if (next.papers === prev.papers || !reviewOnImportSince(vaultPath)) return;
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(flush, 1200);
	});
	return () => {
		unsubscribe();
		if (timer !== undefined) clearTimeout(timer);
	};
}
