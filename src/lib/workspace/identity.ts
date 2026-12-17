import { vaultLoadGeneration as readVaultLoadGeneration } from "@/lib/vault/store";

/** Active Vault load generation (`treeLoadGeneration` in the vault store). */
export function vaultLoadGeneration(): number {
	return readVaultLoadGeneration();
}
