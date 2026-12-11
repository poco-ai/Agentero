import { FileTree } from "@/components/sidebar/file-tree";
import type { PaperMetadata } from "@/lib/paper";
import type { ReviewChangeStatus } from "@/lib/review/api";
import type { FileNode } from "@/lib/vault";
import { loadDirChildren } from "@/lib/vault/store";

const noop = () => {};

export function SidebarVaultPicker({
	nodes,
	vaultPath,
	loading,
	selectedPath = null,
	expandedPaths,
	onVisibleRowCountChange,
	paperMetaByRelPath,
	emptyLabel,
	onSelectFile,
	changeStatusByPath,
}: {
	nodes: FileNode[];
	vaultPath: string;
	loading: boolean;
	/** Absolute path to reveal and highlight (breadcrumb locator). */
	selectedPath?: string | null;
	/** Exact folders to open; suppresses the papers/ default. */
	expandedPaths?: readonly string[];
	/** Current displayed row count (expansion included). */
	onVisibleRowCountChange?: (count: number) => void;
	paperMetaByRelPath: ReadonlyMap<string, PaperMetadata>;
	emptyLabel: string;
	onSelectFile: (node: FileNode) => void;
	changeStatusByPath?: ReadonlyMap<string, ReviewChangeStatus>;
}) {
	return (
		<FileTree
			picker
			nodes={nodes}
			loading={loading}
			selectedPath={selectedPath}
			defaultExpandedPaths={expandedPaths}
			onVisibleRowCountChange={onVisibleRowCountChange}
			vaultPath={vaultPath}
			createDraft={null}
			onConfirmCreate={noop}
			onCancelCreate={noop}
			onSelectFile={onSelectFile}
			paperMetaByRelPath={paperMetaByRelPath}
			emptyLabel={emptyLabel}
			onLoadDirChildren={loadDirChildren}
			changeStatusByPath={changeStatusByPath}
			className="h-full"
		/>
	);
}
