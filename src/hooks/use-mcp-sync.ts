/**
 * Bind the MCP server to the active local vault + Library folder scope,
 * and restore the settings toggle on launch.
 */

import { useEffect } from "react";
import {
	useLibraryStore,
	useSettings,
	useVaultStore,
} from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import {
	mcpSetEnabled,
	mcpSetKnownVaults,
	mcpSetParentDir,
	mcpSetVault,
} from "@/lib/mcp/status";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { getVaultPath } from "@/lib/vault/store";
import { currentWindowLabel } from "@/lib/workspace/store";

export function useMcpSync(): void {
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const recentVaults = useVaultStore((s) => s.recentVaults);
	const libraryScopePath = useLibraryStore((s) => s.scopePath);
	const mcpEnabled = useSettings((s) => s.mcpEnabled);

	useEffect(() => {
		if (!isTauri()) return;
		const local =
			vaultPath && !isRemoteVaultHandle(vaultPath) ? vaultPath : null;
		const bind = () => {
			if (getVaultPath() !== vaultPath) return;
			void mcpSetVault(local).catch((e) => {
				console.warn("[mcp] setVault failed", e);
			});
		};
		bind();
		window.addEventListener("focus", bind);
		return () => window.removeEventListener("focus", bind);
	}, [vaultPath]);

	useEffect(() => {
		if (!isTauri()) return;
		void mcpSetKnownVaults(recentVaults).catch((e) => {
			console.warn("[mcp] setKnownVaults failed", e);
		});
	}, [recentVaults]);

	useEffect(() => {
		if (!isTauri() || !mcpEnabled) return;
		const scope = libraryScopePath
			?.replace(/\\/g, "/")
			.replace(/^\/+|\/+$/g, "");
		const parent =
			scope && (scope === "papers" || scope.startsWith("papers/"))
				? scope
				: "papers";
		void mcpSetParentDir(parent).catch(() => {
			/* ignore */
		});
	}, [libraryScopePath, mcpEnabled]);

	useEffect(() => {
		if (!isTauri() || currentWindowLabel() !== "main") return;
		void mcpSetEnabled(mcpEnabled)
			.then(async (st) => {
				if (mcpEnabled && st.lastError) {
					notifyError(st.lastError);
				}
				const path = getVaultPath();
				if (mcpEnabled && path && !isRemoteVaultHandle(path)) {
					try {
						await mcpSetVault(path);
					} catch (e) {
						console.warn("[mcp] re-bind vault after enable failed", e);
					}
				}
			})
			.catch((e) => {
				notifyError(errorText(e));
			});
	}, [mcpEnabled]);
}
