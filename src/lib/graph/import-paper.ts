import { lookupSubmit } from "@/lib/paper/import-actions";
import { refreshLibrary } from "@/lib/paper/library-store";
import { getVaultPath, vaultLoadGeneration } from "@/lib/vault/store";
export async function importGraphPaper(
	vault: string,
	identifier: string,
	parentDir?: string,
) {
	if (vault !== getVaultPath()) return;
	const generation = vaultLoadGeneration();
	await lookupSubmit([identifier], {
		parentDir,
		onComplete: async () => {
			if (vault === getVaultPath() && generation === vaultLoadGeneration())
				await refreshLibrary();
		},
	});
}
