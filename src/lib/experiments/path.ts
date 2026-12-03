import { toVaultRelative } from "@/lib/core/path";

/** Virtual path for the experiments surface (board + node list). */
export const EXPERIMENTS_VIRTUAL_PATH = "agentero:experiments";

/** Vault-root folder that holds task mirrors and artifacts. */
export const EXPERIMENTS_ROOT_DIR = "experiments";

export function isExperimentsVirtualPath(
	path: string | null | undefined,
): boolean {
	return path === EXPERIMENTS_VIRTUAL_PATH;
}

/** True for the vault-root `experiments/` folder (the sidebar surface). */
export function isExperimentsRoot(
	vaultPath: string | null | undefined,
	path: string,
): boolean {
	if (!vaultPath) return false;
	const rel = toVaultRelative(vaultPath, path).replace(/\/+$/, "");
	return rel.toLowerCase() === EXPERIMENTS_ROOT_DIR;
}
