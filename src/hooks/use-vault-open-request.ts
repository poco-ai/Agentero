/**
 * Listen for Host vault open requests (CLI deep link / second instance).
 */

import { useEffect } from "react";
import { events } from "@/generated/bindings";
import { takePendingVaultOpen } from "@/lib/cli/api";
import { isTauri } from "@/lib/platform/tauri";
import { listenWindowEventSafe } from "@/lib/platform/tauri-events";
import { notifyError } from "@/lib/platform/notify";
import { openLocalVaultPath } from "@/lib/workspace/vault-actions";

export function useVaultOpenRequest(): void {
	useEffect(() => {
		if (!isTauri()) return;
		let cancelled = false;
		/** In-flight path so event + pending take do not double-activate. */
		let inflight: string | null = null;
		let generation = 0;

		const handlePath = async (path: string | undefined | null) => {
			const trimmed = path?.trim();
			if (!trimmed || cancelled) return;
			// Host emits and also queues pending; drain + dedupe the concurrent pair.
			if (inflight === trimmed) return;
			const gen = ++generation;
			inflight = trimmed;
			try {
				try {
					await takePendingVaultOpen();
				} catch {
					// Older Host or no pending — fine.
				}
				if (cancelled || gen !== generation) return;
				await openLocalVaultPath(trimmed);
			} finally {
				if (gen === generation) {
					inflight = null;
				}
			}
		};

		const offOpen = listenWindowEventSafe(
			events.vaultOpenRequest,
			(payload) => {
				void handlePath(payload?.path);
			},
		);
		const offError = listenWindowEventSafe(events.vaultOpenError, (payload) => {
			if (payload?.message) notifyError(payload.message);
		});

		// Startup race: Host may have queued a path before the listener attached.
		void (async () => {
			try {
				const pending = await takePendingVaultOpen();
				if (!cancelled && pending) {
					await handlePath(pending);
				}
			} catch {
				// Non-fatal when the command is unavailable (older Host).
			}
		})();

		return () => {
			cancelled = true;
			offOpen();
			offError();
		};
	}, []);
}
