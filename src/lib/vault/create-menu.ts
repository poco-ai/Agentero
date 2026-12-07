/**
 * Which create actions make sense for a folder (or a file's parent folder),
 * judged from the product area it belongs to. Tables and experiments live in
 * `data/`, notes in `notes/`, writing in `thesis/`, so each area only offers
 * its own actions. The Agent tree is managed by the skills UI and creates
 * nothing from the file tree.
 */
import { toVaultRelative } from "@/lib/core/path";
import type { TreeCreateKind } from "@/lib/vault/store";

export type CreateContext =
	| "data"
	| "notes"
	| "thesis"
	| "papers"
	| "agent"
	| "experiments"
	| null;

const CONTEXT_KINDS = {
	data: ["table", "experiment", "file", "folder"],
	notes: ["file", "folder"],
	thesis: ["file", "folder"],
	papers: ["file", "folder"],
	agent: [],
	experiments: ["table"],
} as const satisfies Record<
	Exclude<CreateContext, null>,
	readonly TreeCreateKind[]
>;

/** Generic surfaces only create notes and folders. */
export const DEFAULT_CREATE_KINDS: readonly TreeCreateKind[] = [
	"file",
	"folder",
];

export function createContextFor(
	vaultPath: string | null,
	path: string | null,
): CreateContext {
	if (!vaultPath || !path) return null;
	const rel = toVaultRelative(vaultPath, path).toLowerCase();
	if (rel === "agents.md" || rel === ".agents" || rel.startsWith(".agents/")) {
		return "agent";
	}
	if (rel === "experiments" || rel.startsWith("experiments/")) {
		return "experiments";
	}
	for (const face of ["data", "notes", "thesis", "papers"] as const) {
		if (rel === face || rel.startsWith(`${face}/`)) return face;
	}
	return null;
}

export function createKindsFor(
	context: CreateContext,
): readonly TreeCreateKind[] {
	return context ? CONTEXT_KINDS[context] : DEFAULT_CREATE_KINDS;
}
