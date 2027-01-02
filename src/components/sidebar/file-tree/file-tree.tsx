import {
	forwardRef,
	memo,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
	FileTree as AiFileTree,
	type SelectMods,
} from "@/components/sidebar/file-tree/file-tree-primitives";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useSettings } from "@/hooks/use-app-stores";
import { cn } from "@/lib/core/utils";
import type {
	PaperLibraryRow,
	PaperMetadata,
	PaperTreeLabelMode,
	PaperTreeSortMode,
} from "@/lib/paper";
import {
	PLAZA_VIRTUAL_PATH,
	type PlazaSource,
	visiblePlazaSources,
} from "@/lib/plaza";
import type { ReviewChangeStatus } from "@/lib/review/api";
import type { FileNode } from "@/lib/vault";
import { createContextFor } from "@/lib/vault/create-menu";
import { isPaperDirectory } from "@/lib/vault/paper-folders";
import { useMovePicker } from "./hooks/use-move-picker";
import { usePaperRowActions } from "./hooks/use-paper-row-actions";
import { useSkillLabels } from "./hooks/use-skill-labels";
import { useTexCompile } from "./hooks/use-tex-compile";
import { useTreeContextMenu } from "./hooks/use-tree-context-menu";
import { useTreeDragDrop } from "./hooks/use-tree-drag-drop";
import { useTreeExpansion } from "./hooks/use-tree-expansion";
import { useTreeIndex, useTreeRows } from "./hooks/use-tree-model";
import { useTreeReveal } from "./hooks/use-tree-reveal";
import { useTreeSelection } from "./hooks/use-tree-selection";
import { MovePickerPopover } from "./move-picker-popover";
import { TreeContextMenuPortal } from "./tree-context-menu";
import { canCopyTreePaths, isVirtualTreePath, pathKey } from "./tree-helpers";
import { TreeCreateInput } from "./tree-inputs";
import {
	LoadingRows,
	PlazaRow,
	PlazaSourceRow,
	ProjectCreateRow,
	TrashRow,
	treeRowIndentStyle,
} from "./tree-rows";
import { TreeRowsViewport } from "./tree-rows-viewport";
import { TreeSelectionBar } from "./tree-selection-bar";
import type { TreeCreateDraft, TreeCreateKind, TreeRenameDraft } from "./types";
import { buildZoteroCollectionReferences } from "./zotero-collection-references";

type FileTreeProps = {
	nodes: FileNode[];
	/** True while the root Vault tree is being loaded. */
	loading?: boolean;
	selectedPath: string | null;
	/** Vault root absolute path — used as create parent for root-level entries. */
	vaultPath: string | null;
	createDraft: TreeCreateDraft | null;
	onConfirmCreate: (name: string) => void;
	onCancelCreate: () => void;
	/** Inline rename draft; replaces the rename dialog for file/folder items. */
	renameDraft?: TreeRenameDraft | null;
	/** Start inline rename for the given tree path. */
	onStartRename?: (path: string) => void;
	/** Confirm inline rename; parent performs the link-aware vault move. */
	onConfirmRename?: (path: string, newName: string) => void | Promise<void>;
	/** Cancel inline rename and clear the draft. */
	onCancelRename?: () => void;
	/** Called for normal files and for paper folders (collapsed leaves). */
	onSelectFile: (node: FileNode) => void;
	/** Virtual library node → papers table in center pane. */
	onSelectLibrary?: () => void;
	/** Virtual trash node → recycle bin view in center pane. */
	onSelectTrash?: () => void;
	/** Virtual 广场 child node → that source's page in center pane. */
	onSelectPlazaSource?: (source: PlazaSource) => void;
	/** Catalog papers used to add Zotero multi-collection references in-place. */
	zoteroCollectionPapers?: PaperLibraryRow[];
	/** Open the real paper selected through that virtual collection view. */
	onOpenZoteroCollectionPaper?: (relPath: string) => void;
	/** Empty recycle bin (confirm + purge). From trash node context menu. */
	onEmptyTrash?: () => void | Promise<void>;
	/** Export library bibliography (Library node context menu). */
	onExportLibrary?: () => void | Promise<void>;
	onRescanLibrary?: () => void | Promise<void>;
	libraryRescanning?: boolean;
	/** True while export (or other library IO) is in progress — disables menu item. */
	libraryExportBusy?: boolean;
	/**
	 * Start an inline create rename for a new file/folder under the given parent.
	 * Parent is derived from the right-clicked path (folder itself, or file's parent).
	 * `writeParentPath` differs only for paper folders, which write under
	 * `attachments/` while the input stays on the paper row.
	 */
	onStartCreate?: (
		kind: TreeCreateKind,
		parentPath: string,
		writeParentPath?: string,
	) => void;
	/** Download PDF (+ TeX if arXiv); no TeX → liteparse PAPER.md. */
	onDownloadPaperAssets?: (paperNode: FileNode) => Promise<void>;
	/** Download missing assets for every incomplete paper (Library row). */
	onDownloadAllMissingAssets?: () => Promise<void>;
	/**
	 * Catalog paper rows keyed by vault-relative path (for `is_read` / read trigger).
	 * Paths normalized without leading/trailing slashes.
	 */
	paperMetaByRelPath?: ReadonlyMap<string, PaperMetadata>;
	/**
	 * How paper folder rows are labeled (Settings → General).
	 * Display-only; disk folder names are unchanged.
	 */
	paperTreeLabelMode?: PaperTreeLabelMode;
	/**
	 * How siblings under each folder are ordered (Settings → General).
	 * Display-only; does not rename or move disk folders.
	 */
	paperTreeSortMode?: PaperTreeSortMode;
	/** Start paper-reader workflow for a paper folder with complete local assets. */
	onReadPaper?: (paperNode: FileNode) => Promise<void>;
	/** Paper row context menu: open the paper's NOTES.md in the reading split. */
	onOpenPaperNotes?: (paperDir: string) => void;
	/** Paper row context menu: open the catalog metadata editor (local vaults). */
	onEditPaperMeta?: (paperDir: string) => void;
	/** Delete a real tree path (file / folder / paper). Parent confirms + performs IO. */
	onDeletePath?: (path: string) => void | Promise<void>;
	/** Batch delete multiple real tree paths (one confirm). */
	onDeletePaths?: (paths: string[]) => void | Promise<void>;
	/** Move paths into a papers/ folder chosen by the inline picker. */
	onMoveTo?: (paths: string[], destParentRel: string) => void;
	/** Move paths to the destination implied by a drag-and-drop target. */
	onDropMove?: (paths: string[], targetPath: string) => void;
	onCopyPaths?: (paths: string[]) => void;
	onCutPaths?: (paths: string[]) => void;
	onPasteInto?: (targetPath: string) => void;
	/** Absolute paths currently staged by Cut (for row dimming). */
	cutPaths?: string[];
	/**
	 * OS PDF drop onto a `papers/` org folder → background import in parent.
	 * `parentDir` is vault-relative (e.g. `papers` or `papers/nlp`).
	 * `items` include absolute path + original filename for metadata defaults.
	 */
	onDropLocalPdfs?: (
		items: Array<{ path: string; sourceName: string }>,
		parentDir: string,
	) => void;
	/**
	 * Lazy tree: load children when a folder with `childrenPending` is expanded.
	 * Parent should call `listVaultDirChildren` and merge via `replaceTreeNodeChildren`.
	 */
	onLoadDirChildren?: (dirPath: string) => void | Promise<void>;
	/**
	 * Read-only picker mode: only real rows (no Recycle Bin / 广场 / create /
	 * Zotero), no rename, drag-drop, context menu or multi-select. Folders
	 * toggle; files (and paper rows) call `onSelectFile`.
	 */
	picker?: boolean;
	/** Message shown in picker mode when there is nothing to open. */
	emptyLabel?: string;
	/**
	 * Exact folders opened on mount; also suppresses the papers/ default so a
	 * locator popover shows only its target branch.
	 */
	defaultExpandedPaths?: readonly string[];
	/** Reports the current number of displayed rows (expansion included). */
	onVisibleRowCountChange?: (count: number) => void;
	/** Optional lightweight git-like status markers (`M`/`A`) keyed by normalized absolute path. */
	changeStatusByPath?: ReadonlyMap<string, ReviewChangeStatus>;
	className?: string;
};

/** Imperative tree controls (global shortcuts / command palette). */
export type FileTreeHandle = {
	/** Collapse the selected folder, or its parent if the row is a leaf / already closed. */
	collapseSelected: () => void;
	/** Only expand papers/ (list direct children; do not expand subfolders). */
	collapseToDefault: () => void;
	/** Copy the selected files and folders to the system clipboard. */
	copySelected: () => void;
	/** Cut the current multi-selection (or selected path if no multi-selection). */
	cutSelected: () => void;
	/** Paste cut items into the currently selected path. */
	pasteIntoSelected: () => void;
	/** Clear the transient multi-selection. */
	clearSelection: () => void;
	/** True while at least one tree row is selected. */
	hasSelection: () => boolean;
	/** Open the move picker for the current multi-selection. */
	moveSelected: (anchor: { x: number; y: number }) => void;
	/** Move the current multi-selection to the recycle bin. */
	deleteSelected: () => void;
};

/**
 * Vault sidebar tree. State lives in the `hooks/` modules (derivation, expand,
 * selection, reveal, drag-drop, paper actions, context menu, move picker);
 * this component wires them to the row renderers.
 */
export const FileTree = memo(
	forwardRef<FileTreeHandle, FileTreeProps>(function FileTree(
		{
			nodes,
			loading = false,
			selectedPath,
			vaultPath,
			createDraft,
			onConfirmCreate,
			onCancelCreate,
			renameDraft,
			onStartRename,
			onConfirmRename,
			onCancelRename,
			onSelectFile,
			onSelectLibrary,
			onSelectTrash,
			onSelectPlazaSource,
			zoteroCollectionPapers = [],
			onOpenZoteroCollectionPaper,
			onEmptyTrash,
			onExportLibrary,
			onRescanLibrary,
			libraryRescanning = false,
			libraryExportBusy = false,
			onStartCreate,
			onDownloadPaperAssets,
			onDownloadAllMissingAssets,
			paperMetaByRelPath,
			paperTreeLabelMode = "title-author",
			paperTreeSortMode = "folder",
			onReadPaper,
			onOpenPaperNotes,
			onEditPaperMeta,
			onDeletePath,
			onDeletePaths,
			onMoveTo,
			onDropMove,
			onCopyPaths,
			onCutPaths,
			onPasteInto,
			cutPaths = [],
			onDropLocalPdfs,
			onLoadDirChildren,
			picker = false,
			emptyLabel,
			defaultExpandedPaths,
			onVisibleRowCountChange,
			changeStatusByPath,
			className,
		},
		ref,
	) {
		const { t } = useTranslation("sidebar");
		const plazaEnabled = useSettings((s) => s.plazaEnabled);
		const plazaHiddenSources = useSettings((s) => s.plazaHiddenSources);
		// A picker never creates/renames, so drafts are inert there.
		const effectiveCreateDraft = picker ? null : createDraft;
		const containerRef = useRef<HTMLDivElement>(null);
		const [treeWidth, setTreeWidth] = useState(0);
		useEffect(() => {
			const element = containerRef.current;
			if (!element) return;
			const measure = () => setTreeWidth(element.getBoundingClientRect().width);
			measure();
			if (typeof ResizeObserver === "undefined") return;
			const observer = new ResizeObserver(measure);
			observer.observe(element);
			return () => observer.disconnect();
		}, []);
		const skillLabels = useSkillLabels(vaultPath, nodes);
		const {
			byPath,
			byPathKey,
			relPathForNode,
			displayNodes,
			treeSelectedPath,
		} = useTreeIndex({
			nodes,
			vaultPath,
			selectedPath,
			paperMetaByRelPath,
			paperTreeLabelMode,
			paperTreeSortMode,
			skillLabels,
		});
		const zoteroCollectionReferences = useMemo(
			() =>
				buildZoteroCollectionReferences({
					papers: zoteroCollectionPapers,
					vaultPath,
					byPathKey,
				}),
			[zoteroCollectionPapers, vaultPath, byPathKey],
		);

		const expansion = useTreeExpansion({
			nodes,
			vaultPath,
			createDraft: effectiveCreateDraft,
			byPathKey,
			onLoadDirChildren,
			initialExpandedPaths: defaultExpandedPaths,
		});

		const { selectableOrder, flatRows } = useTreeRows({
			displayNodes,
			expanded: expansion.expanded,
			createDraft: effectiveCreateDraft,
			vaultPath,
			plazaEnabled,
			plazaHiddenSources,
			zoteroCollectionReferences,
			picker,
		});

		useEffect(() => {
			onVisibleRowCountChange?.(flatRows.length);
		}, [flatRows.length, onVisibleRowCountChange]);

		const activateNode = useCallback(
			(node: FileNode) => {
				// Picker folders browse; paper rows are file-like and open their PDF.
				if (
					picker &&
					node.kind === "directory" &&
					!isPaperDirectory(node.path, node.children)
				) {
					// The folder row already toggled itself when it was selected.
					if (treeSelectedPath !== node.path) expansion.togglePath(node.path);
					return;
				}
				onSelectFile(node);
			},
			[picker, onSelectFile, expansion.togglePath, treeSelectedPath],
		);

		const selection = useTreeSelection({
			vaultPath,
			selectedPath,
			selectableOrder,
			byPath,
			createDraft: effectiveCreateDraft,
			renameDraft,
			containerRef,
			onSelectFile: activateNode,
			onSelectLibrary,
			onSelectTrash,
			onSelectPlazaSource,
			onOpenZoteroCollectionPaper,
			onTogglePath: expansion.togglePath,
			onDeletePath,
			onDeletePaths,
			onCutPaths,
			onPasteInto,
		});

		const handleSelectRow = useCallback(
			(path: string, mods: SelectMods) => {
				selection.handleSelectRow(
					path,
					picker ? { meta: false, ctrl: false, shift: false } : mods,
				);
			},
			[picker, selection.handleSelectRow],
		);

		const handleRenamePath = useCallback(
			(path: string) => {
				if (picker) return false;
				if (!onStartRename || effectiveCreateDraft || renameDraft) return false;
				if (isVirtualTreePath(path)) return false;
				onStartRename(path);
				return true;
			},
			[effectiveCreateDraft, onStartRename, picker, renameDraft],
		);

		const { treeScrollRef, rowVirtualizer, requestReveal } = useTreeReveal({
			treeSelectedPath,
			flatRows,
			expandAncestorsOf: expansion.expandAncestorsOf,
			suppressAutoRevealRef: expansion.suppressAutoRevealRef,
		});

		const dragDrop = useTreeDragDrop({
			byPath,
			byPathKey,
			relPathForNode,
			createDraft,
			renameDraft,
			pathsForAction: selection.pathsForAction,
			containerRef,
			onDropMove,
			onDropLocalPdfs,
		});

		const paperActions = usePaperRowActions({
			nodes,
			onDownloadPaperAssets,
			onDownloadAllMissingAssets,
			onReadPaper,
		});

		const texCompile = useTexCompile();

		const movePicker = useMovePicker({
			containerRef,
			onMoveTo,
			onMoved: selection.clearSelection,
		});

		const cutPathKeys = useMemo(
			() => new Set(cutPaths.map((p) => pathKey(p))),
			[cutPaths],
		);

		const { menuProps, handleContextMenuPath } = useTreeContextMenu({
			nodes,
			vaultPath,
			zoteroCollectionReferences,
			requestReveal,
			byPathKey,
			paperMetaByRelPath,
			byPath,
			cutPaths,
			cutPathKeys,
			createDraft,
			renameDraft,
			libraryExportBusy,
			pathsForAction: selection.pathsForAction,
			prepareContextSelection: selection.prepareContextSelection,
			openMovePicker: movePicker.openPicker,
			onExportLibrary,
			onRescanLibrary,
			libraryRescanning,
			onDownloadAllMissing: paperActions.showLibraryDownload
				? paperActions.downloadAllMissing
				: undefined,
			onEmptyTrash,
			onOpenPaperNotes,
			onEditPaperMeta,
			// Context-menu re-read works for already-read papers too (#958);
			// same row action, so its busy/concurrency guards apply.
			onRereadPaper: onReadPaper ? paperActions.readPaper : undefined,
			onStartCreate,
			onStartRename,
			onDeletePath,
			onDeletePaths,
			onCopyPaths,
			onCutPaths,
			onPasteInto,
			onMoveTo,
			skillLabels,
		});

		const copySelected = useCallback(() => {
			// An open menu targets the right-clicked row, even if another tab is active.
			if (menuProps) return menuProps.onCopy?.();
			if (!onCopyPaths) return;
			// Arrow keys can focus a row without opening it in the editor.
			const path =
				containerRef.current?.querySelector<HTMLElement>("[data-path]:focus")
					?.dataset.path ?? treeSelectedPath;
			const targets = selection.selected.size
				? selection.orderedSelected()
				: path
					? [path]
					: [];
			if (canCopyTreePaths(targets, byPath)) onCopyPaths(targets);
		}, [
			menuProps,
			onCopyPaths,
			selection.selected.size,
			selection.orderedSelected,
			treeSelectedPath,
			byPath,
		]);

		const { collapsePaths, collapseToDefault } = expansion;
		const collapseSelected = useCallback(() => {
			const candidates =
				selection.selected.size > 0
					? [...selection.selected]
					: selectedPath
						? [selectedPath]
						: [];
			collapsePaths(candidates);
		}, [selection.selected, selectedPath, collapsePaths]);
		const moveSelected = useCallback(
			(anchor: { x: number; y: number }) => {
				movePicker.openPicker(selection.orderedSelected(), anchor);
			},
			[movePicker.openPicker, selection.orderedSelected],
		);

		useImperativeHandle(
			ref,
			() => ({
				collapseSelected,
				collapseToDefault,
				copySelected,
				cutSelected: selection.cutSelected,
				pasteIntoSelected: selection.pasteIntoSelected,
				clearSelection: selection.clearSelection,
				hasSelection: () => selection.selected.size > 0,
				moveSelected,
				deleteSelected: selection.runBatchDelete,
			}),
			[
				collapseSelected,
				collapseToDefault,
				copySelected,
				selection.cutSelected,
				selection.pasteIntoSelected,
				selection.clearSelection,
				selection.selected.size,
				moveSelected,
				selection.runBatchDelete,
			],
		);

		const trashRow = <TrashRow />;
		const plazaExpanded = expansion.expanded.has(PLAZA_VIRTUAL_PATH);
		const plazaRows = plazaEnabled ? (
			<>
				<PlazaRow expanded={plazaExpanded} />
				{plazaExpanded
					? visiblePlazaSources(plazaHiddenSources).map((source) => (
							<PlazaSourceRow
								key={source.id}
								source={source}
								style={treeRowIndentStyle(1)}
							/>
						))
					: null}
			</>
		) : null;
		const createRow =
			effectiveCreateDraft && vaultPath ? (
				effectiveCreateDraft.kind === "project" ? (
					<ProjectCreateRow
						vaultPath={vaultPath}
						parentPath={effectiveCreateDraft.parentPath}
						onClose={onCancelCreate}
					/>
				) : (
					<TreeCreateInput
						key={`create-${effectiveCreateDraft.kind}-${effectiveCreateDraft.parentPath}`}
						kind={effectiveCreateDraft.kind}
						fileExtension={
							createContextFor(vaultPath, effectiveCreateDraft.parentPath) ===
							"thesis"
								? ".tex"
								: ""
						}
						onConfirm={onConfirmCreate}
						onCancel={onCancelCreate}
					/>
				)
			) : null;

		return (
			<TooltipProvider delayDuration={300}>
				<div
					ref={containerRef}
					// Scope tree clipboard shortcuts to this surface so viewers
					// keep native copy, cut and paste (see use-app-shortcuts).
					{...(!picker ? { "data-file-tree": "" } : {})}
					className={cn(
						"relative flex min-h-0 flex-1 flex-col select-none text-sm",
						className,
					)}
				>
					{!picker ? (
						<MovePickerPopover
							picker={movePicker}
							vaultPath={vaultPath}
							nodes={nodes}
							paperMetaByRelPath={paperMetaByRelPath}
							paperTreeLabelMode={paperTreeLabelMode}
						/>
					) : null}
					<div
						ref={treeScrollRef}
						className={cn(
							"agentero-scroll min-h-0 flex-1 overflow-y-auto px-2 py-1 [scrollbar-gutter:stable]",
							selection.selected.size >= 2 && "pb-10",
						)}
					>
						{nodes.length === 0 && !effectiveCreateDraft ? (
							picker ? (
								<div className="px-1 py-1">
									{loading ? (
										<LoadingRows />
									) : (
										<p className="px-2 py-2 text-muted-foreground text-xs">
											{emptyLabel ?? t("fileTree.empty")}
										</p>
									)}
								</div>
							) : (
								<>
									{/* Trash + 广场 always available (empty vault or no vault yet). */}
									<AiFileTree
										selectedPath={treeSelectedPath}
										selectedPaths={selection.selected}
										expanded={expansion.expanded}
										onExpandedChange={expansion.setExpandedFromTree}
										onContextMenuPath={handleContextMenuPath}
										onRenamePath={handleRenamePath}
										onSelectRow={handleSelectRow}
									>
										{trashRow}
										{plazaRows}
									</AiFileTree>
									{vaultPath && loading ? (
										<LoadingRows />
									) : vaultPath ? (
										<p className="px-3 py-2 text-muted-foreground text-xs">
											{t("fileTree.empty")}
										</p>
									) : null}
								</>
							)
						) : (
							<AiFileTree
								selectedPath={treeSelectedPath}
								selectedPaths={selection.selected}
								expanded={expansion.expanded}
								onExpandedChange={expansion.setExpandedFromTree}
								onContextMenuPath={picker ? undefined : handleContextMenuPath}
								onRenamePath={handleRenamePath}
								onSelectRow={handleSelectRow}
								readOnly={picker}
								dropTargetPath={picker ? undefined : dragDrop.dropTarget}
								onRowDragStart={
									picker ? undefined : dragDrop.handleRowDragStart
								}
								onRowDragOver={picker ? undefined : dragDrop.handleRowDragOver}
								onRowDrop={picker ? undefined : dragDrop.handleRowDrop}
								onRowDragEnd={picker ? undefined : dragDrop.handleRowDragEnd}
							>
								<TreeRowsViewport
									flatRows={flatRows}
									rowVirtualizer={rowVirtualizer}
									trashRow={trashRow}
									createRow={createRow}
									picker={picker}
									onStartCreate={onStartCreate}
									renameDraft={renameDraft}
									onConfirmRename={onConfirmRename}
									onCancelRename={onCancelRename}
									cutPathKeys={cutPathKeys}
									expanded={expansion.expanded}
									loadingDirs={expansion.loadingDirs}
									relPathForNode={relPathForNode}
									paperMetaByRelPath={paperMetaByRelPath}
									paperTreeLabelMode={paperTreeLabelMode}
									paperActions={paperActions}
									texCompile={texCompile}
									vaultPath={vaultPath}
									skillLabels={skillLabels}
									changeStatusByPath={changeStatusByPath}
								/>
							</AiFileTree>
						)}
					</div>
					{/* Mounted whenever rows are selectable: the pill needs its
					    lane to sink out after the selection drops below two. */}
					{!picker ? (
						<TreeSelectionBar
							count={selection.selected.size}
							compact={treeWidth > 0 && treeWidth < 180}
							canMove={Boolean(onMoveTo)}
							onMove={moveSelected}
							onDelete={selection.runBatchDelete}
							onDone={selection.clearSelection}
						/>
					) : null}
					{!picker && menuProps ? (
						<TreeContextMenuPortal
							{...menuProps}
							scrollRootRef={treeScrollRef}
						/>
					) : null}
				</div>
			</TooltipProvider>
		);
	}),
);
