import { useMemo } from "react";

import { arePaperNotes } from "@/lib/paper/children";
import { type FileNode, vaultRelativePath } from "@/lib/vault";
import { isPaperDirectory } from "@/lib/vault/paper-folders";
import { treeFindNode } from "@/lib/vault/path";

/**
 * Paper units notes can move into (vault-relative): every paper folder under
 * `papers/`, except the ones the sources already sit in. Empty unless every
 * source is a note; other moves keep targeting organization folders only.
 */
export function usePaperUnits(
	vaultPath: string | null,
	nodes: FileNode[],
	sourcePaths: string[],
): string[] {
	return useMemo(() => {
		if (
			!vaultPath ||
			!arePaperNotes(sourcePaths, (path) => treeFindNode(nodes, path))
		) {
			return [];
		}

		const out: string[] = [];
		const walk = (list: FileNode[]) => {
			for (const n of list) {
				if (n.kind !== "directory") continue;
				if (isPaperDirectory(n.path, n.children)) {
					const rel = vaultRelativePath(vaultPath, n.path);
					const holdsSource = sourcePaths.some(
						(src) => src === n.path || src.startsWith(`${n.path}/`),
					);
					if (rel && !holdsSource) out.push(rel);
					continue;
				}
				if (n.children?.length) walk(n.children);
			}
		};

		walk(nodes);
		return out;
	}, [vaultPath, nodes, sourcePaths]);
}
