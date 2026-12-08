import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";
import { type CatalogChangeKind, events } from "@/lib/core/bindings";
import { matchesVault } from "@/lib/core/path";
import { isTauri } from "@/lib/core/tauri";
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
		if (!isTauri()) return;
		const label = getCurrentWindow().label;
		const changes = new Set<CatalogChangeKind>();
		let pending: ReturnType<typeof currentVaultSession> | undefined;
		let disposed = false;
		function resume(active: boolean) {
			if (!active || disposed || !pending) return;
			if (pending.isActive())
				for (const kind of changes) noteCatalogChange(kind);
			changes.clear();
			pending = undefined;
		}
		const stop = listenEventSafe(
			events.catalogChanged,
			({ vaultId, kind, sourceWindow }) => {
				if (sourceWindow === label) return;
				const session = currentVaultSession();
				if (disposed || !matchesVault(session.vaultPath, vaultId)) return;
				if (pending?.signal !== session.signal) changes.clear();
				changes.add(kind);
				pending = session;
				resume(isShellActive());
			},
		);
		const unsubscribe = subscribeShellActivity(resume);
		return () => {
			disposed = true;
			stop();
			unsubscribe();
		};
	}, []);
}
