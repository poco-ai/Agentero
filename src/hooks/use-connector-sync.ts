/** Bind the browser's next save to one workspace and handle scoped save events. */
import { useEffect } from "react";
import { events } from "@/generated/bindings";
import {
	useLibraryStore,
	useSettings,
	useVaultStore,
} from "@/hooks/use-app-stores";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { matchesVault } from "@/lib/core/path";
import {
	connectorSetEnabled,
	connectorSetVault,
} from "@/lib/paper/import/connector";
import { connectorStatusError } from "@/lib/paper/import/connector-errors";
import { scheduleLibraryRefresh } from "@/lib/paper/library-store";
import { isTauri } from "@/lib/platform/tauri";
import { notifyError } from "@/lib/platform/notify";
import { joinVaultPath } from "@/lib/vault";
import { getVaultPath, scheduleTreeRefresh } from "@/lib/vault/store";
import { openPaper } from "@/lib/workspace/actions";
import { currentWindowLabel } from "@/lib/workspace/store";

export function useConnectorSync(): void {
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const libraryScopePath = useLibraryStore((s) => s.scopePath);
	const connectorEnabled = useSettings((s) => s.connectorEnabled);

	// A browser request has no source window. The last workspace selected
	// (focus, vault or folder change) supplies both defaults in a single IPC.
	useEffect(() => {
		if (!isTauri()) return;
		const scope = libraryScopePath
			?.replace(/\\/g, "/")
			.replace(/^\/+|\/+$/g, "");
		const parent =
			scope && (scope === "papers" || scope.startsWith("papers/"))
				? scope
				: "papers";
		const bind = () => {
			if (getVaultPath() !== vaultPath) return;
			void connectorSetVault(vaultPath, parent).catch((e) => {
				console.warn("[connector] setVault failed", e);
			});
		};
		bind();
		window.addEventListener("focus", bind);
		return () => window.removeEventListener("focus", bind);
	}, [vaultPath, libraryScopePath]);

	useEffect(() => {
		if (!isTauri() || currentWindowLabel() !== "main") return;
		void connectorSetEnabled(connectorEnabled)
			.then((st) => {
				const message = connectorStatusError(
					st,
					i18n.getFixedT(null, "settings"),
				);
				if (connectorEnabled && message) notifyError(message);
			})
			.catch((e) => notifyError(errorText(e)));
	}, [connectorEnabled]);

	useTauriEvent(events.connectorItemSaved, (event) => {
		const vault = getVaultPath();
		if (!vault || !matchesVault(vault, event.vaultPath)) return;
		scheduleTreeRefresh();
		scheduleLibraryRefresh();
		const rel = event.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
		if (rel && event.windowLabel === currentWindowLabel()) {
			openPaper(joinVaultPath(vault, rel));
		}
	});

	useTauriEvent(events.connectorError, (event) => {
		if (event.vaultPath && !matchesVault(getVaultPath(), event.vaultPath))
			return;
		const msg = event.message.trim();
		if (msg) notifyError(msg);
	});
}
