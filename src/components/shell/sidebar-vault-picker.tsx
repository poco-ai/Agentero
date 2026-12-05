import { FileTree } from "@/components/sidebar/file-tree";
import type { PaperMetadata } from "@/lib/paper";
import type { FileNode } from "@/lib/vault";
import { loadDirChildren } from "@/lib/vault/store";

const noop = () => {};

export function SidebarVaultPicker({
	nodes,
	vaultPath,
	loading,
	selectedPath = null,
	paperMetaByRelPath,
	emptyLabel,
	onSelectFile,
}: {
	nodes: FileNode[];
	vaultPath: string;
	loading: boolean;
	/** Absolute path to reveal and highlight (breadcrumb locator). */
	selectedPath?: string | null;
	paperMetaByRelPath: ReadonlyMap<string, PaperMetadata>;
	emptyLabel: string;
	onSelectFile: (node: FileNode) => void;
}) {
	return (
		<FileTree
			picker
			nodes={nodes}
			loading={loading}
			selectedPath={selectedPath}
			vaultPath={vaultPath}
			createDraft={null}
			onConfirmCreate={noop}
			onCancelCreate={noop}
			onSelectFile={onSelectFile}
			paperMetaByRelPath={paperMetaByRelPath}
			emptyLabel={emptyLabel}
			onLoadDirChildren={loadDirChildren}
			className="h-full"
		/>
	);
}
