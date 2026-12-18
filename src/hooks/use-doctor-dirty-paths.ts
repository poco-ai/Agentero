import { useEffect, useRef } from "react";
import { doctorSetDirtyPaths } from "@/lib/doctor/api";
import { isTauri } from "@/lib/platform/tauri";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { dirtyVaultPaths } from "@/lib/workspace/actions";
import { sidebarDocuments } from "@/lib/workspace/sidebar-documents";
import { workspaceStore } from "@/lib/workspace/store";
import type { DocTab } from "@/lib/workspace/tabs";

/** Settings runs Doctor in its own WebView. Mirror each editor window separately. */
export function useDoctorDirtyPaths(
	root: string | null,
	document?: DocTab | null,
) {
	const last = useRef("");
	useEffect(() => {
		if (!isTauri() || !root || isRemoteVaultHandle(root)) return;
		const sync = () => {
			const tabs =
				document === undefined ? undefined : document ? [document] : [];
			const paths = dirtyVaultPaths(root, tabs).sort();
			const payload = JSON.stringify([root, paths]);
			if (last.current === payload) return;
			last.current = payload;
			void doctorSetDirtyPaths(root, paths).catch((error) => {
				if (last.current === payload) last.current = "";
				console.warn("[doctor] dirty-path sync failed", error);
			});
		};
		sync();
		if (document !== undefined) return;
		const offWorkspace = workspaceStore.subscribe(sync);
		const offSidebar = sidebarDocuments.subscribe(sync);
		return () => {
			offWorkspace();
			offSidebar();
		};
	}, [root, document]);
	useEffect(() => {
		if (!isTauri() || !root || isRemoteVaultHandle(root)) return;
		return () => {
			last.current = "";
			void doctorSetDirtyPaths(root, []).catch(() => undefined);
		};
	}, [root]);
}
