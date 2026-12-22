import i18n from "@/i18n";
import { normalizePath } from "@/lib/core/path";
import { resolveTexPdfPath, resolveTexRoot } from "@/lib/tex/compile-store";
import { joinVaultPath, vaultRelativePath } from "@/lib/vault/path";
import {
	explicitWritingProjectForPath,
	hasWritingMainFile,
} from "@/lib/vault/writing-manifest";
import { findTexRoot } from "./discover";

export function isWritingPath(vault: string, path: string): boolean {
	const rel = vaultRelativePath(vault, path);
	return Boolean(rel?.toLowerCase().startsWith("thesis/"));
}

/** Before project manifests, a manuscript occupied one top-level folder. */
export function legacyWritingDirectory(
	vault: string,
	path: string,
	directory = true,
): string | null {
	const [shelf, top, child] = vaultRelativePath(vault, path)?.split("/") ?? [];
	return top && (directory || child) && shelf?.toLowerCase() === "thesis"
		? joinVaultPath(vault, `thesis/${top}`)
		: null;
}

/** A project still owns its folders if its configured main file is missing. */
export async function writingProjectOwner(
	vault: string,
	path: string,
	directory: boolean,
	legacyRoots?: Map<string, Promise<string | null>>,
) {
	const project = await explicitWritingProjectForPath(vault, path, directory);
	if (project) return { project, root: project.root };
	const folder = legacyWritingDirectory(vault, path, directory);
	if (!folder) return null;
	const pending = legacyRoots?.get(folder) ?? findTexRoot(vault, folder, 1);
	legacyRoots?.set(folder, pending);
	const root = await pending;
	return root ? { project: null, root } : null;
}

/** Membership follows a project directory, including its non-TeX assets. */
export async function resolveWritingTarget(
	vault: string,
	path: string,
	directory = false,
) {
	const rel = vaultRelativePath(vault, path);
	if (!rel || !isWritingPath(vault, path)) return null;
	const owner = await writingProjectOwner(vault, path, directory);
	const explicit = owner?.project;
	if (explicit) {
		if (!(await hasWritingMainFile(vault, explicit)))
			throw new Error(i18n.t("sidebar:writing.missingMainFile"));
		const root = explicit.root;
		const compiledPdf =
			/\.pdf$/i.test(path) &&
			normalizePath(path) === normalizePath(await resolveTexPdfPath(root));
		return { root, compiledPdf, project: explicit };
	}
	const parts = rel.split("/");
	let root = owner?.root ?? null;
	// Support older vaults with main.tex directly in thesis/, but never borrow
	// another project's root for an unrelated folder.
	if (!root && !directory) {
		const legacy = await findTexRoot(vault, joinVaultPath(vault, "thesis"), 0);
		if (
			legacy &&
			(parts.length === 2 ||
				(/\.pdf$/i.test(path) &&
					normalizePath(path) ===
						normalizePath(await resolveTexPdfPath(legacy))))
		)
			root = legacy;
	}
	if (!root) return null;
	root = await resolveTexRoot(root);
	const compiledPdf =
		/\.pdf$/i.test(path) &&
		normalizePath(path) === normalizePath(await resolveTexPdfPath(root));
	return { root, compiledPdf };
}
