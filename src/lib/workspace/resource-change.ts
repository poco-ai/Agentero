import { normalizePathKey } from "@/lib/vault/path";
import { currentVaultSession } from "@/lib/vault/store";
import { hasUnsavedChanges, prepareLeave } from "./prepare-leave";
import { getSidebarDocuments } from "./sidebar-documents";
import { getTabs } from "./store";

function under(path: string, roots: string[]) {
	const key = normalizePathKey(path);
	return roots.some((root) => key === root || key.startsWith(root + "/"));
}

const changing = new Set<string[]>();

export function resourceChanging(path: string) {
	for (const roots of changing) if (under(path, roots)) return true;
	return false;
}

// Keep the leave reservation until the host confirms which files moved.
// New views and edits during the request must survive the commit.
export async function trashOpenResources(
	paths: string[],
	move: () => Promise<string[]>,
	close: (path: string, sidebarIds: string[]) => void,
) {
	const session = currentVaultSession();
	const roots = paths.map(normalizePathKey);
	const affected = (keys: string[]) =>
		[...getTabs(), ...getSidebarDocuments()].filter(
			(tab) =>
				under(tab.path, keys) || (tab.notesPath && under(tab.notesPath, keys)),
		);
	const viewIds = affected(roots).map((tab) => tab.id);
	await prepareLeave({ reason: "close-view", viewIds }, async () => {
		if (
			!session.isActive() ||
			affected(roots).some((tab) => !viewIds.includes(tab.id)) ||
			hasUnsavedChanges(viewIds)
		)
			return false;
		changing.add(roots);
		try {
			const moved = await move();
			for (const path of moved) {
				if (!session.isActive()) return false;
				const keys = [normalizePathKey(path)];
				const current = affected(keys);
				if (
					current.some((tab) => !viewIds.includes(tab.id)) ||
					hasUnsavedChanges(current.map((tab) => tab.id))
				)
					continue;
				close(
					path,
					getSidebarDocuments()
						.filter((tab) => under(tab.path, keys))
						.map((tab) => tab.id),
				);
			}
			return true;
		} finally {
			changing.delete(roots);
		}
	});
}
