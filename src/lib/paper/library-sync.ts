import { normalizeRelPaperPath } from "@/lib/core/path";
import type { PaperLibraryRow } from "@/lib/paper/types";

export type PaperPathMove = {
	id: string;
	fromRel: string;
	toRel: string;
};

export type PaperPathRemoval = {
	id: string;
	rel: string;
};

export type PaperPathPlan = {
	moves: PaperPathMove[];
	removals: PaperPathRemoval[];
};

/**
 * Diff two catalog snapshots by paper id.
 *
 * A paper whose path changed moved; a paper id missing from `next` left the
 * vault (external delete or a cross-vault move). A removal whose path is
 * reoccupied by another row keeps its tabs: the folder still exists.
 */
export function planPaperPathChanges(
	previous: readonly PaperLibraryRow[],
	next: readonly PaperLibraryRow[],
): PaperPathPlan {
	const previousById = new Map<string, string>();
	for (const row of previous) {
		const id = row.id?.trim();
		const rel = normalizeRelPaperPath(row.path ?? "");
		if (!id || !rel || previousById.has(id)) continue;
		previousById.set(id, rel);
	}
	const nextById = new Map<string, string>();
	const occupied = new Set<string>();
	for (const row of next) {
		const rel = normalizeRelPaperPath(row.path ?? "");
		if (rel) occupied.add(rel);
		const id = row.id?.trim();
		if (!id || !rel || nextById.has(id)) continue;
		nextById.set(id, rel);
	}

	const moves: PaperPathMove[] = [];
	for (const [id, toRel] of nextById) {
		const fromRel = previousById.get(id);
		if (!fromRel || fromRel === toRel) continue;
		moves.push({ id, fromRel, toRel });
	}
	const removals: PaperPathRemoval[] = [];
	for (const [id, rel] of previousById) {
		if (nextById.has(id) || occupied.has(rel)) continue;
		removals.push({ id, rel });
	}
	return { moves, removals };
}
