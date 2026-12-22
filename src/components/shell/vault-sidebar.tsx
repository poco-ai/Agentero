/**
 * Left rail: vault header (magic wand / recents / import), file tree, and the
 * Paper Info panel. Subscribes to the vault/library/ui stores directly so
 * tree updates no longer re-render the whole App.
 */

import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { registerFileTreeHandle } from "@/components/shell/file-tree-registry";
import {
	FileTree,
	type FileTreeHandle,
	VaultSidebarHeader,
} from "@/components/sidebar/file-tree";
import { PaperInfoPanel } from "@/components/sidebar/paper-info-panel";
import { useTexProject } from "@/components/sidebar/use-tex-project";
import { WritingOutline } from "@/components/writing/writing-outline";
import {
	useLibraryStore,
	useSettings,
	useUiStore,
	useVaultStore,
	useWorkspaceStore,
} from "@/hooks/use-app-stores";
import { useTreeCreateActions } from "@/hooks/use-tree-create-actions";
import { errorText } from "@/lib/core/error";
import type { PaperTag } from "@/lib/paper";
import {
	isPaperDirectory,
	isPapersRoot,
	PAPER_ATTACHMENTS_DIR,
	paperDirFromPath,
	resolvePapersParentDir,
} from "@/lib/paper";
import {
	dropLocalPdfs,
	enqueueLookup,
	enqueueLookupBatch,
	importLocalPdf,
} from "@/lib/paper/import-actions";
import {
	discoverCitingPapers,
	downloadAllMissingAssets,
	editPaperMetaFromTree,
	libraryExport,
	libraryImport,
	rescanLibraryPapers,
} from "@/lib/paper/library-actions";
import { notifyError } from "@/lib/platform/notify";
import {
	setAlphaXivOpen,
	setZoteroOpen,
	setZoteroSyncOpen,
} from "@/lib/shell/ui-store";
import {
	joinVaultPath,
	resolveCreateParent,
	treeFindNode,
	vaultDisplayName,
	vaultRelativePath,
} from "@/lib/vault";
import { createContextFor } from "@/lib/vault/create-menu";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { loadDirChildren, type TreeCreateKind } from "@/lib/vault/store";
import {
	openPaper,
	openPaperNotes,
	openPlazaSource,
	selectFileNode,
	selectLibrary,
	selectTrash,
} from "@/lib/workspace/actions";
import { paperTagsChange } from "@/lib/workspace/papers/actions";
import {
	downloadPaperAssetsAction,
	readPaper,
} from "@/lib/workspace/papers/assets";
import {
	cancelCreate,
	cancelRenamePath,
	confirmCreate,
	confirmRenamePath,
	createNewVault,
	cutSelectedPaths,
	dropMovePaths,
	emptyTrash,
	movePathsTo,
	openRecentVault,
	openRemoteVault,
	openVault,
	pasteCutPaths,
	removeRecent,
	startCreate,
	startRenamePath,
	trashPathsAndNotify,
} from "@/lib/workspace/vault-actions";
import { bindWritingVault } from "@/lib/writing/store";

// Stable callbacks so the memoized header / tree bail out on unrelated renders.
// The wand returns as soon as its inputs are queued; the background task HUD
// carries the rest of the lifecycle, so the next identifier can be submitted
// while earlier jobs still run.
const onLookupSubmit = async (texts: string[]) => {
	await enqueueLookup(texts);
};
const onLookupBatchSubmit = async (texts: string[]) => {
	const queued = await enqueueLookupBatch(texts);
	// Enqueue already closed the popover; a batch failure surfaces as a toast
	// and on the task row.
	void queued?.settled.catch((error) => {
		notifyError(errorText(error));
	});
};
const onImportBibliography = () => void libraryImport();
const onImportLocalPdf = () => void importLocalPdf();
const onOpenRecent = (p: string) => void openRecentVault(p);
const onOpenVaultClick = () => void openVault();
const onCreateVaultClick = () => void createNewVault();
const onOpenRemoteVaultClick = (args: {
	host: string;
	user?: string;
	remotePath: string;
}) => void openRemoteVault(args);
const onMigrateZotero = () => setZoteroOpen(true);
const onImportAlphaXiv = () => setAlphaXivOpen(true);
const onSyncZotero = () => setZoteroSyncOpen(true);
const onConfirmCreate = (name: string) => void confirmCreate(name);
const onConfirmRename = (path: string, name: string) =>
	confirmRenamePath(path, name);
const onCancelRename = () => cancelRenamePath();
const onDeletePath = (path: string) => void trashPathsAndNotify([path]);
const onDeletePaths = (paths: string[]) => void trashPathsAndNotify(paths);
const onMoveTo = (paths: string[], dest: string) =>
	void movePathsTo(paths, dest);
const onDropMove = (paths: string[], targetPath: string) =>
	void dropMovePaths(paths, targetPath);
const onPasteInto = (targetPath: string) => void pasteCutPaths(targetPath);
const onEmptyTrash = () => void emptyTrash();
const onExportLibrary = () => void libraryExport();
const onRescanLibrary = () => void rescanLibraryPapers();
const onDiscoverCiting = () => void discoverCitingPapers();

/** Catalog keys are vault-relative with forward slashes and no edge slashes. */
function normalizePaperRelPath(path: string | null | undefined): string | null {
	if (!path) return null;
	const normalized = path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	return normalized || null;
}

export function VaultSidebar() {
	const fileTreeRef = useRef<FileTreeHandle>(null);
	useEffect(() => {
		registerFileTreeHandle(fileTreeRef.current);
		return () => registerFileTreeHandle(null);
	});
	const { t } = useTranslation(["app", "sidebar"]);
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const tree = useVaultStore((s) => s.tree);
	const treeWithWriting = useMemo(() => {
		if (!vaultPath) return tree;
		const dataRoot = joinVaultPath(vaultPath, "data")
			.replaceAll("\\", "/")
			.toLowerCase();
		// Legacy `data/` folders stay visible only while they hold content. New
		// vaults never scaffold one, and new work belongs in `experiments/`.
		const withoutEmptyData = tree.filter((node) => {
			if (node.kind !== "directory") return true;
			if (node.path.replaceAll("\\", "/").toLowerCase() !== dataRoot)
				return true;
			return !(
				Array.isArray(node.children) &&
				node.children.length === 0 &&
				!node.childrenPending
			);
		});
		const withRoot = (nodes: typeof tree, name: string) => {
			const path = joinVaultPath(vaultPath, name);
			const present = nodes.some(
				(node) =>
					node.path.replaceAll("\\", "/").toLowerCase() ===
					path.replaceAll("\\", "/").toLowerCase(),
			);
			return present
				? nodes
				: [
						...nodes,
						{
							id: path,
							path,
							name,
							kind: "directory" as const,
							children: [],
						},
					];
		};
		return withRoot(withRoot(withoutEmptyData, "thesis"), "experiments");
	}, [tree, vaultPath]);
	const treeLoading = useVaultStore((s) => s.treeLoading);
	const treeSelectedPath = useVaultStore((s) => s.treeSelectedPath);
	const activeTab = useWorkspaceStore(
		(s) => s.tabs.find((tab) => tab.id === s.activeTabId) ?? null,
	);
	// Header "+" mirrors the folder or active document: same product-area
	// actions as the tree menu, and hidden when the area has nothing to create.
	const createTarget = useMemo(() => {
		if (!vaultPath) return { parent: null, paperBase: false };
		const selected =
			treeSelectedPath && treeFindNode(treeWithWriting, treeSelectedPath)
				? treeSelectedPath
				: null;
		const activePath =
			activeTab?.path && treeFindNode(treeWithWriting, activeTab.path)
				? activeTab.path
				: null;
		const focusPath = selected ?? activePath;
		if (!focusPath || createContextFor(vaultPath, focusPath) === "agent")
			return { parent: null, paperBase: false };
		const parent = resolveCreateParent(vaultPath, focusPath, treeWithWriting);
		// The library root manages its own folders; don't offer tree create there.
		if (isPapersRoot(parent)) {
			return { parent: null, paperBase: false };
		}
		const baseNode = treeFindNode(treeWithWriting, parent);
		const paperBase =
			baseNode?.kind === "directory" &&
			isPaperDirectory(baseNode.path, baseNode.children);
		return {
			parent,
			paperBase: Boolean(paperBase),
		};
	}, [activeTab, vaultPath, treeSelectedPath, treeWithWriting]);
	const { kinds } = useTreeCreateActions(vaultPath, createTarget.parent);
	const onCreate = useCallback(
		(kind: TreeCreateKind) => {
			if (!vaultPath || !createTarget.parent) return;
			const writeParent =
				createTarget.paperBase && kind === "folder"
					? joinVaultPath(createTarget.parent, PAPER_ATTACHMENTS_DIR)
					: undefined;
			startCreate(kind, createTarget.parent, writeParent);
		},
		[vaultPath, createTarget],
	);
	const paperFolders = useVaultStore((s) => s.paperFolders);
	const createDraft = useVaultStore((s) => s.createDraft);
	const renameDraft = useVaultStore((s) => s.renameDraft);
	const busy = useVaultStore((s) => s.busy);
	const recentVaults = useVaultStore((s) => s.recentVaults);
	const cutPaths = useVaultStore((s) => s.cutPaths);
	const ioBusy = useLibraryStore((s) => s.ioBusy);
	const libraryRescanning = useLibraryStore((s) => s.rescanning);
	const paperMetaByRelPath = useLibraryStore((s) => s.paperMetaByRelPath);
	const papers = useLibraryStore((s) => s.papers);
	const lookupOpenSignal = useUiStore((s) => s.lookupOpenSignal);
	const hoveredPaperPath = useUiStore((s) => s.hoveredPaperPath);
	const paperTreeLabelMode = useSettings((s) => s.paperTreeLabelMode);
	const paperTreeSortMode = useSettings((s) => s.paperTreeSortMode);
	const paperMeta = activeTab?.paperMeta ?? null;
	const texProjectPath = useTexProject(
		vaultPath,
		activeTab?.path ?? null,
		activeTab?.writingRoot ?? activeTab?.texRoot,
	);
	useLayoutEffect(() => {
		bindWritingVault(vaultPath);
	}, [vaultPath]);

	// While a paper / note tab hydrates, its own `paperMeta` is still null.
	// Resolve the owning paper from the tree/path so Paper Info does not
	// unmount/remount and resize the tree viewport mid-open (WebKit
	// blank-until-scroll, #738).
	const fallbackPaperRel = useMemo(() => {
		if (!activeTab || !vaultPath || activeTab.paperMeta) return null;
		const treeNode = treeFindNode(tree, activeTab.path);
		const paperAbs =
			treeNode?.kind === "directory" &&
			isPaperDirectory(treeNode.path, treeNode.children)
				? treeNode.path
				: paperDirFromPath(activeTab.path, paperFolders);
		if (!paperAbs) return null;
		return normalizePaperRelPath(vaultRelativePath(vaultPath, paperAbs));
	}, [activeTab, vaultPath, paperFolders, tree]);

	// Prefer the catalog snapshot: library tag edits update it while the open
	// tab may still hold an older copy.
	const activePaperPath = normalizePaperRelPath(
		paperMeta?.path ?? fallbackPaperRel,
	);
	const activePaperMeta = activePaperPath
		? (paperMetaByRelPath.get(activePaperPath) ?? paperMeta)
		: paperMeta;
	// Hovering a Library row previews that paper without opening it.
	const hoveredPaperKey = normalizePaperRelPath(hoveredPaperPath);
	const hoveredPaperMeta = hoveredPaperKey
		? (paperMetaByRelPath.get(hoveredPaperKey) ?? null)
		: null;
	// Auto-hide on non-paper surfaces; only papers and Library hover are shown.
	const displayedPaperMeta = activePaperMeta ?? hoveredPaperMeta;
	const onPaperTagsChange = useCallback(
		async (tags: PaperTag[]) => {
			if (!displayedPaperMeta) return;
			await paperTagsChange(displayedPaperMeta, tags);
		},
		[displayedPaperMeta],
	);
	const onOpenZoteroCollectionPaper = useCallback(
		(relPath: string) => {
			if (!vaultPath) return;
			// Keep the user in the read-only Zotero hierarchy; the reference still
			// opens its one real paper folder, without scrolling the physical tree.
			openPaper(joinVaultPath(vaultPath, relPath), { revealTree: false });
		},
		[vaultPath],
	);

	const lookupParentDir = useMemo(
		() => resolvePapersParentDir(vaultPath, treeSelectedPath, tree),
		[vaultPath, treeSelectedPath, tree],
	);

	return (
		<>
			<div className="shrink-0">
				<VaultSidebarHeader
					title={
						vaultPath && isRemoteVaultHandle(vaultPath)
							? `${vaultDisplayName(vaultPath)} · ${t("app:vault.remoteBadge")}`
							: vaultDisplayName(vaultPath)
					}
					lookupParentDir={lookupParentDir}
					onLookupSubmit={onLookupSubmit}
					onCreate={onCreate}
					createKinds={kinds}
					onLookupBatchSubmit={onLookupBatchSubmit}
					onImportBibliography={onImportBibliography}
					onImportLocalPdf={onImportLocalPdf}
					importBusy={ioBusy === "import"}
					importPdfBusy={ioBusy === "import-pdf"}
					busy={busy}
					isDemo={vaultPath === null}
					lookupOpenSignal={lookupOpenSignal}
					recentVaults={recentVaults}
					vaultPath={vaultPath}
					onOpenRecent={onOpenRecent}
					onRemoveRecent={removeRecent}
					onOpenVault={onOpenVaultClick}
					onCreateVault={onCreateVaultClick}
					onOpenRemoteVault={onOpenRemoteVaultClick}
					onMigrateZotero={onMigrateZotero}
					onImportAlphaXiv={onImportAlphaXiv}
					onSyncZotero={onSyncZotero}
				/>
			</div>
			<div className="flex min-h-0 flex-1 flex-col">
				<div className="flex min-h-0 flex-1 flex-col pl-1">
					<FileTree
						ref={fileTreeRef}
						nodes={treeWithWriting}
						loading={treeLoading}
						selectedPath={treeSelectedPath}
						vaultPath={vaultPath}
						createDraft={createDraft}
						onConfirmCreate={onConfirmCreate}
						onCancelCreate={cancelCreate}
						renameDraft={renameDraft}
						onStartRename={startRenamePath}
						onConfirmRename={onConfirmRename}
						onCancelRename={onCancelRename}
						onDeletePath={onDeletePath}
						onDeletePaths={onDeletePaths}
						onMoveTo={onMoveTo}
						onDropMove={onDropMove}
						onCutPaths={cutSelectedPaths}
						onPasteInto={onPasteInto}
						cutPaths={cutPaths}
						onDropLocalPdfs={dropLocalPdfs}
						onSelectFile={selectFileNode}
						onSelectLibrary={selectLibrary}
						onSelectTrash={selectTrash}
						onSelectPlazaSource={openPlazaSource}
						zoteroCollectionPapers={papers}
						onOpenZoteroCollectionPaper={onOpenZoteroCollectionPaper}
						onEmptyTrash={onEmptyTrash}
						onExportLibrary={onExportLibrary}
						onRescanLibrary={onRescanLibrary}
						libraryRescanning={libraryRescanning}
						libraryExportBusy={ioBusy === "export"}
						onDiscoverCiting={onDiscoverCiting}
						citingScanBusy={ioBusy !== null}
						onStartCreate={startCreate}
						onDownloadPaperAssets={downloadPaperAssetsAction}
						onDownloadAllMissingAssets={downloadAllMissingAssets}
						paperMetaByRelPath={paperMetaByRelPath}
						paperTreeLabelMode={paperTreeLabelMode}
						paperTreeSortMode={paperTreeSortMode}
						onReadPaper={readPaper}
						onOpenPaperNotes={openPaperNotes}
						onEditPaperMeta={
							vaultPath && !isRemoteVaultHandle(vaultPath)
								? editPaperMetaFromTree
								: undefined
						}
						onLoadDirChildren={loadDirChildren}
					/>
				</div>
			</div>
			{texProjectPath ? (
				<div className="flex h-[35%] min-h-32 shrink-0 flex-col">
					<WritingOutline texPath={texProjectPath} />
				</div>
			) : !displayedPaperMeta ? null : (
				<PaperInfoPanel
					meta={displayedPaperMeta}
					onTagsChange={onPaperTagsChange}
				/>
			)}
		</>
	);
}
