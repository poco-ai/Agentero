import { toVaultRelative } from "@/lib/core/path";

/** Virtual path for the unified Lab overview (cluster + campaigns + tables). */
export const EXPERIMENTS_VIRTUAL_PATH = "agentero:experiments";

/** Virtual path prefix for an individual Campaign workbench tab. */
export const CAMPAIGN_VIRTUAL_PREFIX = "agentero:campaign:";

/** Vault-root folder that holds campaigns, runs, and results tables. */
export const EXPERIMENTS_ROOT_DIR = "experiments";

export function isExperimentsVirtualPath(
	path: string | null | undefined,
): boolean {
	return path === EXPERIMENTS_VIRTUAL_PATH;
}

export function campaignVirtualPath(campaignId: string): string {
	return `${CAMPAIGN_VIRTUAL_PREFIX}${campaignId}`;
}

export function isCampaignVirtualPath(
	path: string | null | undefined,
): boolean {
	return (
		typeof path === "string" &&
		path.startsWith(CAMPAIGN_VIRTUAL_PREFIX) &&
		path.length > CAMPAIGN_VIRTUAL_PREFIX.length
	);
}

export function campaignIdFromVirtualPath(
	path: string | null | undefined,
): string | null {
	if (!isCampaignVirtualPath(path) || !path) return null;
	return path.slice(CAMPAIGN_VIRTUAL_PREFIX.length);
}

export function isAnyLabVirtualPath(path: string | null | undefined): boolean {
	return isExperimentsVirtualPath(path) || isCampaignVirtualPath(path);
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

/** If `path` is `experiments/<slug>` (direct child folder), return `<slug>`. */
export function campaignIdFromDiskPath(
	vaultPath: string | null | undefined,
	path: string,
): string | null {
	if (!vaultPath) return null;
	const rel = toVaultRelative(vaultPath, path).replace(/\/+$/, "");
	const prefix = `${EXPERIMENTS_ROOT_DIR}/`;
	if (!rel.toLowerCase().startsWith(prefix)) return null;
	const rest = rel.slice(prefix.length);
	if (!rest || rest.includes("/")) return null;
	return rest;
}
