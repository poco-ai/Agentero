/**
 * Which create actions make sense for a folder (or a file's parent folder),
 * judged from the product area it belongs to. Experiments (campaigns and
 * tables) live in `experiments/`, notes in `notes/`, writing in `thesis/`, so
 * each area only offers its own actions. The Agent tree is managed by the
 * skills UI and creates nothing from the file tree.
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
	// Legacy `data/` folders stay browsable, but new work goes to `experiments/`.
	data: [],
	notes: ["note", "file", "folder"],
	thesis: ["project", "folder"],
	papers: ["note", "folder"],
	agent: [],
	experiments: ["experiment", "table", "note", "file", "folder"],
} as const satisfies Record<
	Exclude<CreateContext, null>,
	readonly TreeCreateKind[]
>;

/** Plain directories and source folders inside a writing project. */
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
	inWritingProject?: boolean,
): readonly TreeCreateKind[] {
	if (context === "thesis") {
		// Never offer a nested project while ownership is still unknown.
		if (inWritingProject === undefined) return [];
		if (inWritingProject) return DEFAULT_CREATE_KINDS;
	}
	return context ? CONTEXT_KINDS[context] : DEFAULT_CREATE_KINDS;
}
