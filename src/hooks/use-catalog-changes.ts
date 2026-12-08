import { useEffect } from "react";
import { events } from "@/lib/core/bindings";
import { matchesVault } from "@/lib/core/path";
import { listenEventSafe } from "@/lib/core/tauri-events";
import { noteCatalogChange } from "@/lib/lifecycle/refresh-wave";
import {
	isShellActive,
	subscribeShellActivity,
} from "@/lib/vault/shell-activity";
import { currentVaultSession } from "@/lib/vault/store";

/** Host broadcasts to all windows. An inactive window needs only one
 * invalidation for its current session, even after a long sync. */
export function useCatalogChanges() {
	useEffect(() => {
		let pending: ReturnType<typeof currentVaultSession> | undefined;
		let disposed = false;
		function resume(active: boolean) {
			if (!active || disposed || !pending) return;
			if (pending.isActive()) noteCatalogChange();
			pending = undefined;
		}
		const stop = listenEventSafe(events.catalogChanged, ({ vaultId }) => {
			const session = currentVaultSession();
			if (disposed || !matchesVault(session.vaultPath, vaultId)) return;
			pending = session;
			resume(isShellActive());
		});
		const unsubscribe = subscribeShellActivity(resume);
		return () => {
			disposed = true;
			stop();
			unsubscribe();
		};
	}, []);
}
