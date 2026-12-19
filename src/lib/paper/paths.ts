import { sameRelPaperPath } from "@/lib/core/path";

/** A catalog ID can span multiple folders. Match every supplied key so a
 * moved or replaced row cannot receive edits meant for another copy. */
export function matchesCatalogPaper(
	row: { id: string; path: string },
	ref: { id?: string; path?: string },
): boolean {
	if (ref.id && ref.id !== row.id) return false;
	return ref.path ? sameRelPaperPath(row.path, ref.path) : !!ref.id;
}

export * from "@/lib/vault/paper-paths";
