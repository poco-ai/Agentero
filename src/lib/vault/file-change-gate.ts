/**
 * Activity-gated `vault:file-changed` subscription.
 *
 * While the shell is hidden or unfocused, payloads are buffered. Returning to
 * the foreground flushes them in order so tree / editor / wiki work does not
 * run against an invisible window.
 */

import { events } from "@/generated/bindings";
import { logger } from "@/lib/platform/logger";
import { listenWindowEventSafe } from "@/lib/platform/tauri-events";
import type { VaultFileChangedPayload } from "@/lib/vault/fs-watch";
import {
	isShellActive,
	subscribeShellActivity,
} from "@/lib/vault/shell-activity";

export type VaultFileChangedHandler = (
	payload: VaultFileChangedPayload,
) => void | Promise<void>;

/**
 * Listen for Host vault file changes, buffering while the shell is inactive.
 * The disposer drops any still-buffered payloads.
 */
export function listenVaultFileChangedGated(
	handler: VaultFileChangedHandler,
	accept?: (payload: VaultFileChangedPayload) => boolean,
): () => void {
	const buffer: VaultFileChangedPayload[] = [];
	let flushing = false;
	let disposed = false;

	const flush = () => {
		if (disposed || flushing) return;
		if (!isShellActive() || buffer.length === 0) return;
		flushing = true;
		void (async () => {
			try {
				while (!disposed && buffer.length > 0 && isShellActive()) {
					const next = buffer.shift();
					if (!next) break;
					try {
						await handler(next);
					} catch (error) {
						logger.warn("Vault change handler failed", {
							error: String(error),
						});
					}
				}
			} finally {
				flushing = false;
				if (!disposed && buffer.length > 0 && isShellActive()) flush();
			}
		})();
	};

	const unlisten = listenWindowEventSafe(events.vaultFileChanged, (payload) => {
		// Evaluate transaction echoes at arrival. A preceding rename may
		// establish or expire a suppression window while this item is queued.
		if (disposed || (accept && !accept(payload))) return;
		// Foreground deliveries share the same FIFO. In particular, B → C
		// cannot repath the catalog until A → B has finished remapping tabs.
		buffer.push(payload);
		flush();
	});

	const unsubActivity = subscribeShellActivity((active) => {
		if (active) flush();
	});

	return () => {
		disposed = true;
		buffer.length = 0;
		unlisten();
		unsubActivity();
	};
}
