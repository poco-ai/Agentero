import { isWikiTargetPath } from "@/lib/vault/path-kinds";

export { isWikiTargetPath };

/**
 * Watcher rename events cannot reliably distinguish files from directories.
 * Handle known Wiki targets and extensionless, directory-like paths; an
 * explicit non-target extension only needs the normal workspace refresh.
 */
export function renameMayAffectWikiTargets(paths: readonly string[]): boolean {
	if (paths.length === 0) return true;
	return paths.some(
		(path) =>
			isWikiTargetPath(path) || !/(^|[\\/])[^\\/]*\.[^./\\]+$/.test(path),
	);
}
