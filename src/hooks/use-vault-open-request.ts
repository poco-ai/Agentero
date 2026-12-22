/**
 * Listen for Host vault open requests (CLI deep link / second instance).
 */

import { useEffect } from "react";
import { events } from "@/generated/bindings";
import { takePendingVaultOpen } from "@/lib/cli/api";
import { listenPending } from "@/lib/cli/pending";
import { matchesVault } from "@/lib/core/path";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { listenWindowEventSafe } from "@/lib/platform/tauri-events";
import { vaultStore } from "@/lib/vault/store";
import { openLocalVaultPath } from "@/lib/workspace/vault-actions";

export function useVaultOpenRequest(): void {
	useEffect(() => {
		if (!isTauri()) return;
		const offError = listenWindowEventSafe(events.vaultOpenError, (payload) => {
			if (payload?.message) notifyError(payload.message);
		});
		const offOpen = listenPending(
			(wake) => listenWindowEventSafe(events.vaultOpenRequest, wake),
			takePendingVaultOpen,
			async (path: string) => {
				await openLocalVaultPath(path);
				return matchesVault(vaultStore.getState().vaultPath, path);
			},
		);
		return () => {
			offOpen();
			offError();
		};
	}, []);
}
