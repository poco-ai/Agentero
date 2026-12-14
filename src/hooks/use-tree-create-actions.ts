import { useWritingProject } from "@/hooks/use-writing-project";
import { createContextFor, createKindsFor } from "@/lib/vault/create-menu";

/** Resolve the destination directory, even when a file was selected. */
export function useTreeCreateActions(
	vault: string | null | undefined,
	parent: string | null,
) {
	const context = createContextFor(vault ?? null, parent);
	const lookup = useWritingProject(
		vault,
		context === "thesis" ? parent : null,
		true,
	);
	const project = lookup.status === "ready" ? lookup.project : null;
	const inside =
		lookup.status === "ready" ? Boolean(project || lookup.legacy) : undefined;
	const kinds = vault && parent ? createKindsFor(context, inside) : [];
	return { kinds, project, context };
}
