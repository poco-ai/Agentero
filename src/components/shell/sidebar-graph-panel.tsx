import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useState } from "react";
import { PaperGraph } from "@/components/graph/paper-graph";
import {
	useLibraryStore,
	useUiStore,
	useVaultStore,
	useWorkspaceStore,
} from "@/hooks/use-app-stores";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { openLibraryPaper } from "@/lib/workspace/papers/actions";
import { sidebarVaultRelative } from "@/lib/workspace/sidebar-files";
import type { SidebarPanelParams } from "@/lib/workspace/sidebar-tabs";
export function SidebarGraphPanel({
	api,
}: IDockviewPanelProps<SidebarPanelParams>) {
	const vaultPath = useVaultStore((s) => s.vaultPath);

	const libraryPapers = useLibraryStore((s) => s.papers);
	const railOpen = useUiStore(
		(s) => s.rightSidebarOpen || s.rightRailSlidingOut,
	);
	const activeTab = useWorkspaceStore(
		(s) => s.tabs.find((tab) => tab.id === s.activeTabId) ?? null,
	);

	const [visible, setVisible] = useState(api.isVisible);
	useEffect(() => {
		const subscription = api.onDidVisibilityChange(({ isVisible }) =>
			setVisible(isVisible),
		);
		return () => subscription.dispose();
	}, [api]);

	const seed =
		vaultPath && activeTab?.kind === "paper"
			? sidebarVaultRelative(vaultPath, activeTab.path)
			: null;
	const focus =
		seed ??
		(vaultPath && activeTab?.kind === "file"
			? sidebarVaultRelative(vaultPath, activeTab.path)
			: null);
	return (
		<div
			data-sidebar-view={api.id}
			className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-sidebar"
		>
			<PaperGraph
				key={vaultPath}
				sidebar
				vault={vaultPath}
				papers={libraryPapers}
				visible={visible && railOpen}
				seed={focus}
				canCompare={!!seed && !!vaultPath && !isRemoteVaultHandle(vaultPath)}
				onOpen={openLibraryPaper}
			/>
		</div>
	);
}
