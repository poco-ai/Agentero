import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { getLastVaultPath, getRecentVaults } from "@/lib/vault/session";

/**
 * The vault the experiments board mirrors into. Remote workspace handles are
 * not filesystem roots, so fall back to the last local vault — the board is a
 * local resource, nodes are what run remotely.
 */
export function boardVaultPath(activeVault: string | null): string | null {
	if (activeVault && !isRemoteVaultHandle(activeVault)) return activeVault;
	return getLastVaultPath() ?? getRecentVaults()[0] ?? null;
}
