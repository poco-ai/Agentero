import { ensurePaperRows, listPapers, rescanPapers } from "@/lib/paper/api";
import type { PaperLibraryRow } from "@/lib/paper/types";
import { getVaultPath } from "@/lib/vault/store";

type WatchRefresh = {
	ensurePaths: string[];
	beforePublish: (
		papers: PaperLibraryRow[],
		isCurrent: () => boolean,
	) => Promise<void>;
};

let generation = 0;
let latestList = 0;
// A foreground read can overtake a watcher read. The next winning snapshot
// still has to reconcile moved tabs against the pre-publish catalog.
let pendingWatch: {
	vault: string;
	reconcile: WatchRefresh["beforePublish"];
} | null = null;

export function invalidateCatalogRefresh(): void {
	generation++;
	pendingWatch = null;
}

/** A rescan or targeted ensure may finish after another list. Order snapshots
 * by the read itself so that a completed repair always gets a fresh read. */
export async function refreshCatalog(
	vault: string,
	source: "list" | "rescan" | WatchRefresh,
	publish: (papers: PaperLibraryRow[]) => void,
): Promise<void> {
	const scope = generation;
	const watch =
		typeof source === "object"
			? { vault, reconcile: source.beforePublish }
			: null;
	if (watch) pendingWatch = watch;
	let request = latestList;
	const sameVault = () => scope === generation && getVaultPath() === vault;
	const isCurrent = () => sameVault() && request === latestList;
	try {
		if (source === "rescan") await rescanPapers(vault);
		else if (typeof source === "object" && source.ensurePaths.length)
			await ensurePaperRows(vault, source.ensurePaths);
		if (!sameVault()) return;
		// An overlapping list may already have published during ensure.
		if (watch) pendingWatch = watch;
		request = ++latestList;
		const papers = await listPapers(vault);
		if (!isCurrent()) return;
		const pending = pendingWatch;
		if (pending?.vault === vault) {
			// Workspace remapping is best effort. Always publish a current snapshot.
			await pending.reconcile(papers, isCurrent).catch(() => {});
			if (!isCurrent()) return;
			if (pendingWatch === pending) pendingWatch = null;
		}
		publish(papers);
	} catch {
		// Watcher bursts retry on the next change and retain the last good rows.
		if (!watch && pendingWatch?.vault !== vault && isCurrent()) publish([]);
	}
}
