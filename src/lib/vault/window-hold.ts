import { commands } from "@/generated/bindings";
import { errorText } from "@/lib/core/error";
import { callCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import { isRemoteVaultHandle } from "./remote/remote-vault";

// Shared by all scopes in this WebView, including StrictMode remounts.
// A synchronous teardown queues its release before the next hold.
let pending = Promise.resolve();
function ordered<T>(run: () => Promise<T>): Promise<T> {
	const task = pending.then(run);
	pending = task.then(
		() => undefined,
		() => undefined,
	);
	return task;
}

export async function holdWindowVault(path: string) {
	if (!isTauri() || !path || isRemoteVaultHandle(path)) return null;
	return ordered(async () => {
		try {
			const lease = await callCommand(() => commands.vaultHold(path), {
				fallback: "vault hold failed",
			});
			return {
				path,
				release: () =>
					ordered(async () => {
						await callCommand(() => commands.vaultRelease(path, lease), {
							fallback: "vault release failed",
						}).catch((error) =>
							logger.warn("vault release failed", { error: errorText(error) }),
						);
					}),
			};
		} catch (error) {
			logger.warn("vault hold failed", { error: errorText(error) });
			return null;
		}
	});
}
