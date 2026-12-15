import { useEffect, useState } from "react";
import { useStore } from "zustand";
import {
	useVaultStore,
	useWorkspaceStore,
	useWritingStore,
} from "@/hooks/use-app-stores";
import { vaultRelativePath } from "@/lib/vault/path";
import type { FileNode } from "@/lib/vault/types";
import {
	type ExplicitWritingProject,
	explicitWritingProjectForPath,
	writingLibraryRelative,
} from "@/lib/writing/project-manifest";
import { writingProjectOwner } from "@/lib/writing/project-target";
import { writingHistoryProjectRel } from "@/lib/writing/session";
import { writingTreeStore } from "@/lib/writing/tree-target";

type ProjectLookup =
	| { status: "pending" }
	| { status: "error"; message: string }
	| {
			status: "ready";
			project: ExplicitWritingProject | null;
			legacy?: boolean;
	  };

const PENDING: ProjectLookup = { status: "pending" };
const EMPTY: ProjectLookup = { status: "ready", project: null };

// Menus, empty hints and folder rows share the same directory reads until
// the tree or writing revision changes.
type DirectoryLookups = {
	revision: number;
	owners: Map<string, Promise<ProjectLookup>>;
	legacyRoots: Map<string, Promise<string | null>>;
};
const directoryLookups = new WeakMap<FileNode[], DirectoryLookups>();

function lookupProject(
	vault: string,
	path: string,
	directory: boolean,
	tree: FileNode[],
	revision: number,
): Promise<ProjectLookup> {
	if (!directory) {
		return explicitWritingProjectForPath(vault, path).then((project) => ({
			status: "ready",
			project,
		}));
	}
	let cache = directoryLookups.get(tree);
	if (cache?.revision !== revision) {
		cache = { revision, owners: new Map(), legacyRoots: new Map() };
		directoryLookups.set(tree, cache);
	}
	const existing = cache.owners.get(path);
	if (existing) return existing;
	const pending = writingProjectOwner(
		vault,
		path,
		true,
		cache.legacyRoots,
	).then<ProjectLookup>((owner) => ({
		status: "ready",
		project: owner?.project ?? null,
		legacy: Boolean(owner && !owner.project),
	}));
	cache.owners.set(path, pending);
	return pending;
}

export function useWritingProject(
	vault: string | null | undefined,
	path: string | null,
	directory = false,
): ProjectLookup {
	const rel = vault && path ? writingLibraryRelative(vault, path) : null;
	const tree = useVaultStore((state) => (rel ? state.tree : null));
	const revision = useStore(writingTreeStore, (state) => state.revision);
	const [lookup, setLookup] = useState<{
		key: string;
		result: ProjectLookup;
	}>();
	const key =
		rel && rel !== "thesis" ? `${vault}:${rel}:${revision}:${directory}` : "";
	useEffect(() => {
		if (!key || !vault || !path || !tree) return;
		let cancelled = false;
		void lookupProject(vault, path, directory, tree, revision).then(
			(result) => {
				if (!cancelled) setLookup({ key, result });
			},
			(error: unknown) => {
				if (!cancelled)
					setLookup({
						key,
						result: { status: "error", message: String(error) },
					});
			},
		);
		return () => {
			cancelled = true;
		};
	}, [key, vault, path, directory, tree, revision]);
	if (!key) return EMPTY;
	return lookup?.key === key ? lookup.result : PENDING;
}

/** Resolve history and Git scope before offering operations that use it. */
export function useWritingProjectRelative(
	vault: string | null | undefined,
	path: string | null,
): string | null {
	const lookup = useWritingProject(vault, path);
	if (!vault || !path || lookup.status !== "ready") return null;
	return lookup.project
		? vaultRelativePath(vault, lookup.project.directory)
		: writingHistoryProjectRel(vault, path);
}

export function useActiveWritingRoot(): string | null {
	const workspaceRoot = useWorkspaceStore(
		(state) =>
			state.tabs.find((tab) => tab.id === state.activeTabId)?.writingRoot ??
			null,
	);
	const deskRoot = useWritingStore((state) => state.activeRoot);
	return workspaceRoot ?? deskRoot;
}
