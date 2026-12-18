/**
 * Windowed row list: positions virtual items and dispatches each flattened row
 * to its renderer (virtual rows, inline drafts, paper leaves, files/folders).
 */
import type { Virtualizer } from "@tanstack/react-virtual";
import { Bot, FolderIcon, ScrollText, Sparkles } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { useStore } from "zustand";
import { TREE_ROW_INDENT_STEP_PX } from "@/components/sidebar/tree-row-styles";
import { contextPathIcon } from "@/lib/agent/context-path-icon";
import { normalizePath } from "@/lib/core/path";
import {
	formatPaperTreeLabel,
	type PaperMetadata,
	type PaperTreeLabelMode,
	paperAssetDownloadReasons,
	paperHasVisibleChildren,
	paperNeedsRead,
} from "@/lib/paper";
import {
	loadReadingProgress,
	readingProgressStore,
} from "@/lib/paper/reading-progress-store";
import { PLAZA_VIRTUAL_PATH } from "@/lib/plaza";
import type { ReviewChangeStatus } from "@/lib/review/api";
import type { FileNode } from "@/lib/vault";
import {
	isVaultAgentRoot,
	isVaultSkillDirectory,
	type SkillTreeLabel,
} from "@/lib/vault/agent-tree";
import type { PaperRowActions } from "./hooks/use-paper-row-actions";
import type { TexCompileActions } from "./hooks/use-tex-compile";
import { pathKey } from "./tree-helpers";
import { TreeRenameInput } from "./tree-inputs";
import {
	EmptyCreateRow,
	NodeTreeRow,
	PaperTreeRow,
	PlazaRow,
	PlazaSourceRow,
	treeRowIndentStyle,
	ZoteroCollectionReferenceRow,
} from "./tree-rows";
import type { FlatRow, TreeCreateKind, TreeRenameDraft } from "./types";

type RowContext = {
	cutPathKeys: ReadonlySet<string>;
	expanded: ReadonlySet<string>;
	loadingDirs: ReadonlySet<string>;
	relPathForNode: (absPath: string) => string;
	paperMetaByRelPath?: ReadonlyMap<string, PaperMetadata>;
	paperTreeLabelMode: PaperTreeLabelMode;
	paperActions: PaperRowActions;
	texCompile?: TexCompileActions;
	vaultPath?: string | null;
	skillLabels?: ReadonlyMap<string, SkillTreeLabel>;
	changeStatusByPath?: ReadonlyMap<string, ReviewChangeStatus>;
	renameDraft?: TreeRenameDraft | null;
	onConfirmRename?: (path: string, newName: string) => void | Promise<void>;
	onCancelRename?: () => void;
};

export type TreeRowsViewportProps = RowContext & {
	flatRows: FlatRow[];
	rowVirtualizer: Virtualizer<HTMLDivElement, Element>;
	trashRow: ReactNode;
	createRow: ReactNode;
	/** Read-only picker: paper rows open their PDF instead of expanding. */
	picker?: boolean;
	/** Start inline create for a hint row under an empty product folder. */
	onStartCreate?: (
		kind: TreeCreateKind,
		parentPath: string,
		writeParentPath?: string,
	) => void;
};

function PaperLeafRow({
	node,
	depth,
	ctx,
	picker,
}: {
	node: FileNode;
	depth: number;
	ctx: RowContext;
	picker?: boolean;
}): ReactNode {
	const { paperActions: actions } = ctx;
	const meta =
		ctx.paperMetaByRelPath?.get(ctx.relPathForNode(node.path)) ?? null;
	const downloadReasons = paperAssetDownloadReasons(node, meta);
	const showDownload =
		!picker && actions.canDownloadPaper && downloadReasons.length > 0;
	const showRead =
		!picker &&
		actions.canReadPaper &&
		!showDownload &&
		paperNeedsRead(node, meta);
	const isDownloading =
		actions.downloadingPath === node.path || actions.downloadingAll;
	const isReading = actions.readingPath === node.path;
	const relPath = ctx.relPathForNode(node.path);
	const progress = useStore(readingProgressStore, (state) =>
		state.byPath.get(relPath),
	);
	useEffect(() => {
		if (ctx.vaultPath) void loadReadingProgress(ctx.vaultPath);
	}, [ctx.vaultPath]);
	return (
		<PaperTreeRow
			node={node}
			depth={depth}
			isCut={ctx.cutPathKeys.has(pathKey(node.path))}
			progress={progress}
			label={
				picker
					? meta?.title?.trim() || node.name
					: formatPaperTreeLabel(ctx.paperTreeLabelMode, meta, node.name)
			}
			downloadReasons={downloadReasons}
			isDownloading={isDownloading}
			isReading={isReading}
			rowBusy={
				isDownloading ||
				isReading ||
				Boolean(actions.downloadingPath) ||
				actions.downloadingAll ||
				Boolean(actions.readingPath)
			}
			expandable={!picker && paperHasVisibleChildren(node)}
			expanded={ctx.expanded.has(node.path)}
			onDownload={showDownload ? () => actions.downloadPaper(node) : undefined}
			onRead={showRead ? () => actions.readPaper(node) : undefined}
		/>
	);
}

function RenameRow({
	node,
	ctx,
	isPaper,
}: {
	node: FileNode;
	ctx: RowContext;
	isPaper?: boolean;
}): ReactNode {
	if (!ctx.renameDraft) return null;
	let icon: ReactNode;
	if (isPaper) {
		icon = <ScrollText className="size-4 shrink-0 text-muted-foreground" />;
	} else if (isVaultAgentRoot(ctx.vaultPath, node.path)) {
		icon = <Bot className="size-4 shrink-0 text-muted-foreground" />;
	} else if (isVaultSkillDirectory(ctx.vaultPath, node.path)) {
		icon = <Sparkles className="size-4 shrink-0 text-muted-foreground" />;
	} else if (node.kind === "directory") {
		icon = <FolderIcon className="size-4 text-blue-500" />;
	} else {
		const Icon = contextPathIcon(node.name);
		icon = <Icon className="size-4 text-muted-foreground" />;
	}
	return (
		<TreeRenameInput
			initialName={ctx.renameDraft.currentName}
			icon={icon}
			onConfirm={(newName) => ctx.onConfirmRename?.(node.path, newName)}
			onCancel={() => ctx.onCancelRename?.()}
		/>
	);
}

function renderRow(
	row: FlatRow,
	props: TreeRowsViewportProps,
	depth: number,
): ReactNode {
	if (row.kind === "trash") return props.trashRow;
	if (row.kind === "plaza")
		return <PlazaRow expanded={props.expanded.has(PLAZA_VIRTUAL_PATH)} />;
	if (row.kind === "plazaSource")
		return (
			<PlazaSourceRow source={row.source} style={treeRowIndentStyle(depth)} />
		);
	if (row.kind === "zoteroCollectionReference") {
		return (
			<ZoteroCollectionReferenceRow
				path={row.path}
				label={row.paper.title || row.paper.id}
				depth={depth}
			/>
		);
	}
	if (row.kind === "createHint") {
		return props.vaultPath ? (
			<EmptyCreateRow
				vaultPath={props.vaultPath}
				parentPath={row.parentPath}
				depth={depth}
				onStart={props.onStartCreate}
			/>
		) : null;
	}
	if (row.kind === "create")
		return (
			<div style={{ paddingLeft: depth * TREE_ROW_INDENT_STEP_PX }}>
				{props.createRow}
			</div>
		);
	if (props.renameDraft?.path === row.node.path) {
		return (
			<div style={{ paddingLeft: depth * TREE_ROW_INDENT_STEP_PX }}>
				<RenameRow node={row.node} ctx={props} isPaper={row.paperLeaf} />
			</div>
		);
	}
	if (row.paperLeaf)
		return (
			<PaperLeafRow
				node={row.node}
				depth={depth}
				ctx={props}
				picker={props.picker}
			/>
		);
	return (
		<NodeTreeRow
			node={row.node}
			depth={depth}
			isCut={props.cutPathKeys.has(pathKey(row.node.path))}
			pendingLoad={
				Boolean(row.node.childrenPending) ||
				props.loadingDirs.has(row.node.path)
			}
			expanded={props.expanded.has(row.node.path)}
			texCompile={props.texCompile}
			vaultPath={props.vaultPath}
			skillLabels={props.skillLabels}
			changeStatus={
				row.node.kind === "file"
					? props.changeStatusByPath?.get(normalizePath(row.node.path))
					: undefined
			}
		/>
	);
}

export function TreeRowsViewport(props: TreeRowsViewportProps) {
	const { flatRows, rowVirtualizer } = props;
	return (
		<div
			className="relative w-full"
			style={{ height: rowVirtualizer.getTotalSize() }}
		>
			{rowVirtualizer.getVirtualItems().map((vi) => {
				const row = flatRows[vi.index];
				if (!row) return null;
				const depth =
					row.kind === "trash" || row.kind === "plaza"
						? 0
						: row.kind === "plazaSource"
							? 1
							: row.depth;
				return (
					<div
						key={row.key}
						data-index={vi.index}
						ref={rowVirtualizer.measureElement}
						className="absolute left-0 w-full"
						style={{
							// Prefer `top` over `transform: translateY(...)`. Per-row
							// compositor layers go blank in WKWebView (Tauri macOS)
							// after paper open / tree refresh until the next scroll.
							top: vi.start,
						}}
					>
						{renderRow(row, props, depth)}
					</div>
				);
			})}
		</div>
	);
}
