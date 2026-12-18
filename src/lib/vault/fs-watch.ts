import { commands, type VaultFileChangedEvent } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";

/**
 * Payload of the `vault:file-changed` event emitted by the Host watcher.
 * Wire shape from the generated bindings; subscribe via `events.vaultFileChanged`.
 */
export type VaultFileChangedPayload = VaultFileChangedEvent;

/** Start (or restart) watching the given Vault directory for this window. */
export async function startVaultWatch(
	vaultPath: string,
	generation: number,
): Promise<void> {
	if (!isTauri() || !vaultPath) return;
	// Remote vaults (`remote:<sessionId>`) have no local notify path.
	if (isRemoteVaultHandle(vaultPath)) return stopVaultWatch();
	await callCommand(() => commands.fsWatchStart(vaultPath, generation));
}

/** Stop watching the Vault for this window. */
export async function stopVaultWatch(): Promise<void> {
	if (!isTauri()) return;
	await callCommand(() => commands.fsWatchStop());
}
