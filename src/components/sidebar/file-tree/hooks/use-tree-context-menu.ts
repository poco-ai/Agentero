/**
 * Right-click menu state for the vault tree: which row is targeted, the derived
 * menu capabilities, and every menu action (create, rename, cut/paste, move,
 * delete, library export, empty trash).
 */
import {
	type MouseEvent as ReactMouseEvent,
	useCallback,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useTreeCreateActions } from "@/hooks/use-tree-create-actions";
import {
	isPaperDirectory,
	isPapersRoot,
	PAPER_ATTACHMENTS_DIR,
	type PaperMetadata,
	paperNeedsAssetDownload,
} from "@/lib/paper";
import { TRASH_VIRTUAL_PATH } from "@/lib/paper/api";
import { notifyError } from "@/lib/platform/notify";
import { PLAZA_SOURCES, PLAZA_VIRTUAL_PATH } from "@/lib/plaza";
import { getSettings, patchSettings } from "@/lib/settings/store";
import {
	type FileNode,
	joinVaultPath,
	resolveCreateParent,
	vaultRelativePath,
} from "@/lib/vault";
import { isVaultAgentRoot } from "@/lib/vault/agent-tree";
import { createContextFor } from "@/lib/vault/create-menu";
import { normalizePathKey } from "@/lib/vault/path";
import { setTreeSelectedPath } from "@/lib/vault/store";
import { openTexPdf } from "@/lib/workspace/actions";
import {
	addFilePathToChat,
	copyFilePath,
} from "@/lib/workspace/file-path-actions";
import { removeZoteroReference } from "@/lib/workspace/papers/actions";
import { isTexPath } from "@/lib/workspace/viewer";
import type { TreeContextMenuPortalProps } from "../tree-context-menu";
import { pathKey, VAULT_ROOT_LABEL_KEY, vaultRootFace } from "../tree-helpers";
import type {
	TreeContextMenu,
	TreeCreateDraft,
	TreeCreateKind,
	TreeRenameDraft,
} from "../types";
import {
	findZoteroCollectionReference,
	isZoteroCollectionReferencePath,
	type ZoteroCollectionReference,
} from "../zotero-collection-references";

/** Virtual rows and `agentero:` pseudo paths have no OS location. */
function hasLocalOsPath(path: string): boolean {
	return Boolean(path) && !path.startsWith("agentero:");
}

/** Deepest paper directory that contains `path` (or is `path` itself). */
function owningPaperDirectory(path: string, nodes: FileNode[]): string | null {
	const target = normalizePathKey(path);
	let best: string | null = null;
	const walk = (list: FileNode[]) => {
		for (const node of list) {
			if (
				node.kind === "directory" &&
				isPaperDirectory(node.path, node.children)
			) {
				const key = normalizePathKey(node.path);
				if (target === key || target.startsWith(`${key}/`)) {
					if (!best || node.path.length > best.length) best = node.path;
				}
			}
			if (node.children?.length) walk(node.children);
		}
	};
	walk(nodes);
	return best;
}

/**
 * Catalog id for a paper-directory row. Files and plain folders get none,
 * and a paper with no loaded metadata stays undefined.
 */
function paperDirectoryCatalogId(
	isPaperMenu: boolean,
	vaultPath: string | null,
	menuPath: string,
	paperMetaByRelPath: ReadonlyMap<string, PaperMetadata> | undefined,
): string | undefined {
	if (!isPaperMenu || !vaultPath || !paperMetaByRelPath) return undefined;
	const rel = vaultRelativePath(vaultPath, menuPath);
	if (!rel) return undefined;
	const key = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	const id = paperMetaByRelPath.get(key)?.id.trim();
	return id || undefined;
}

/** Catalog metadata for a paper-directory row, if loaded. */
function paperDirectoryMeta(
	isPaperMenu: boolean,
	vaultPath: string | null,
	menuPath: string,
	paperMetaByRelPath: ReadonlyMap<string, PaperMetadata> | undefined,
): PaperMetadata | undefined {
	if (!isPaperMenu || !vaultPath || !paperMetaByRelPath) return undefined;
	const rel = vaultRelativePath(vaultPath, menuPath);
	if (!rel) return undefined;
	const key = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	return paperMetaByRelPath.get(key);
}

export type TreeContextMenuState = {
	/** Non-null while the menu is open — spread onto `TreeContextMenuPortal`. */
	menuProps: TreeContextMenuPortalProps | null;
	handleContextMenuPath: (path: string, event: ReactMouseEvent) => void;
};

export function useTreeContextMenu({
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
	citingScanBusy,
	pathsForAction,
	prepareContextSelection,
	openMovePicker,
	onExportLibrary,
	onRescanLibrary,
	libraryRescanning,
	onDiscoverCiting,
	onDownloadAllMissing,
	onEmptyTrash,
	onOpenPaperNotes,
	onEditPaperMeta,
	onRereadPaper,
	onStartCreate,
	onStartRename,
	onDeletePath,
	onDeletePaths,
	onCutPaths,
	onPasteInto,
	onMoveTo,
	skillLabels,
}: {
	nodes: FileNode[];
	vaultPath: string | null;
	zoteroCollectionReferences: ReadonlyMap<string, ZoteroCollectionReference[]>;
	requestReveal: () => void;
	byPathKey: ReadonlyMap<string, FileNode>;
	/** Catalog rows keyed by vault-relative path. Used only for paper-directory ids. */
	paperMetaByRelPath?: ReadonlyMap<string, PaperMetadata>;
	byPath: ReadonlyMap<string, FileNode>;
	cutPaths: string[];
	cutPathKeys: ReadonlySet<string>;
	createDraft: TreeCreateDraft | null;
	renameDraft?: TreeRenameDraft | null;
	libraryExportBusy: boolean;
	citingScanBusy: boolean;
	pathsForAction: (path: string) => string[];
	/** Right-click keeps an existing group, otherwise makes this the sole target. */
	prepareContextSelection: (path: string) => void;
	openMovePicker: (paths: string[], anchor?: { x: number; y: number }) => void;
	onExportLibrary?: () => void | Promise<void>;
	onRescanLibrary?: () => void | Promise<void>;
	libraryRescanning?: boolean;
	onDiscoverCiting?: () => void | Promise<void>;
	/** Papers root menu: download assets for every incomplete paper. */
	onDownloadAllMissing?: () => void | Promise<void>;
	onEmptyTrash?: () => void | Promise<void>;
	onOpenPaperNotes?: (paperDir: string) => void;
	onEditPaperMeta?: (paperDir: string) => void;
	/** Paper row: restart paper-reader even when already marked read (#958). */
	onRereadPaper?: (paperNode: FileNode) => void | Promise<void>;
	onStartCreate?: (
		kind: TreeCreateKind,
		parentPath: string,
		writeParentPath?: string,
	) => void;
	onStartRename?: (path: string) => void;
	onDeletePath?: (path: string) => void | Promise<void>;
	onDeletePaths?: (paths: string[]) => void | Promise<void>;
	onCutPaths?: (paths: string[]) => void;
	onPasteInto?: (targetPath: string) => void;
	onMoveTo?: (paths: string[], destParentRel: string) => void;
	skillLabels?: ReadonlyMap<string, { name: string }>;
}): TreeContextMenuState {
	const { t } = useTranslation("sidebar");
	const [menu, setMenu] = useState<TreeContextMenu | null>(null);
	const menuRef = useRef<HTMLDivElement>(null);

	const close = useCallback(() => setMenu(null), []);

	const handleContextMenuPath = useCallback(
		(path: string, event: ReactMouseEvent) => {
			if (createDraft || renameDraft) return;
			// Only virtual rows with a dedicated menu are actionable.
			if (
				!hasLocalOsPath(path) &&
				path !== TRASH_VIRTUAL_PATH &&
				path !== PLAZA_VIRTUAL_PATH &&
				!isZoteroCollectionReferencePath(path)
			) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			prepareContextSelection(path);
			setMenu({ path, x: event.clientX, y: event.clientY });
		},
		[createDraft, renameDraft, prepareContextSelection],
	);

	const copyPath = useCallback((path: string) => {
		// Write while this click is still the user gesture. Closing the menu
		// first moves focus back to the PDF before the clipboard write starts.
		copyFilePath(path);
		setMenu(null);
	}, []);

	// Toggle a Plaza source without closing the menu (multi-toggle friendly).
	const togglePlazaSource = useCallback((id: string) => {
		const current = getSettings().plazaHiddenSources;
		patchSettings({
			plazaHiddenSources: current.includes(id)
				? current.filter((s) => s !== id)
				: [...current, id],
		});
	}, []);

	// A folder creates inside itself, a file beside itself.
	const createParent =
		vaultPath &&
		menu &&
		hasLocalOsPath(menu.path) &&
		createContextFor(vaultPath, menu.path) !== "agent"
			? resolveCreateParent(vaultPath, menu.path, nodes)
			: null;
	const { kinds } = useTreeCreateActions(vaultPath, createParent);
	if (!menu) {
		return { menuProps: null, handleContextMenuPath };
	}

	// Never hand a reference to the ordinary file actions or extension menus.
	if (isZoteroCollectionReferencePath(menu.path)) {
		const ref = findZoteroCollectionReference(
			menu.path,
			zoteroCollectionReferences,
		);
		if (!vaultPath || !ref) return { menuProps: null, handleContextMenuPath };
		return {
			handleContextMenuPath,
			menuProps: {
				menu,
				menuRef,
				vaultPath,
				onClose: close,
				menuCount: 1,
				isPaperMenu: false,
				isLibraryMenu: false,
				createKinds: [],
				libraryExportBusy: false,
				citingScanBusy: false,
				canPasteAtTarget: false,
				zoteroReference: {
					locate: () => {
						close();
						const path = joinVaultPath(vaultPath, ref.paper.path);
						const original =
							byPath.get(path) ?? byPathKey.get(normalizePathKey(path));
						if (original?.kind !== "directory") {
							notifyError(t("fileTree.originalPaperMissing"));
							return;
						}
						setTreeSelectedPath(original.path);
						requestReveal();
					},
					remove: () => {
						close();
						void removeZoteroReference(vaultPath, ref.paper, ref.collection);
					},
				},
			},
		};
	}

	const targets = pathsForAction(menu.path);
	const menuNode = byPath.get(menu.path);
	const isPaperMenu =
		menuNode?.kind === "directory" &&
		isPaperDirectory(menuNode.path, menuNode.children);
	// The `papers/` root folder carries the library actions.
	const isLibraryMenu =
		menuNode?.kind === "directory" && isPapersRoot(menuNode.path);
	const targetIsVirtual = menu.path === TRASH_VIRTUAL_PATH;
	const targetKey = pathKey(menu.path);
	const canPasteAtTarget =
		cutPaths.length > 0 &&
		!targetIsVirtual &&
		Boolean(menu.path) &&
		!cutPathKeys.has(targetKey) &&
		!cutPaths.some((p) => targetKey.startsWith(`${pathKey(p)}/`));

	// Paper folders write under attachments/, surfaced as the paper's children.
	const owningPaper = hasLocalOsPath(menu.path)
		? owningPaperDirectory(menu.path, nodes)
		: null;
	const folderWriteParent =
		owningPaper &&
		createParent &&
		pathKey(createParent) === pathKey(owningPaper)
			? joinVaultPath(owningPaper, PAPER_ATTACHMENTS_DIR)
			: undefined;

	const rootFace = menuNode ? vaultRootFace(vaultPath, menuNode.path) : null;
	const skillLabel = skillLabels?.get(normalizePathKey(menu.path))?.name;
	const menuNodeName = isVaultAgentRoot(vaultPath, menu.path)
		? t("fileTree.vaultRoot.agents")
		: (skillLabel ??
			(rootFace ? t(VAULT_ROOT_LABEL_KEY[rootFace]) : menuNode?.name));
	const menuProps: TreeContextMenuPortalProps = {
		menu,
		menuRef,
		vaultPath,
		paperId: paperDirectoryCatalogId(
			isPaperMenu,
			vaultPath,
			menu.path,
			paperMetaByRelPath,
		),
		menuCount: targets.length,
		menuNodeName,
		isPaperMenu,
		isLibraryMenu,
		createKinds: kinds,
		libraryExportBusy,
		libraryRescanning,
		citingScanBusy,
		canPasteAtTarget,
		plazaSources:
			menu.path === PLAZA_VIRTUAL_PATH
				? PLAZA_SOURCES.map((source) => ({
						source,
						hidden: getSettings().plazaHiddenSources.includes(source.id),
					}))
				: undefined,
		onTogglePlazaSource:
			menu.path === PLAZA_VIRTUAL_PATH ? togglePlazaSource : undefined,
		onClose: close,
		onRescanLibrary: onRescanLibrary
			? () => {
					setMenu(null);
					void onRescanLibrary();
				}
			: undefined,
		onExportLibrary: onExportLibrary
			? () => {
					setMenu(null);
					void onExportLibrary();
				}
			: undefined,
		onDiscoverCiting: onDiscoverCiting
			? () => {
					setMenu(null);
					void onDiscoverCiting();
				}
			: undefined,
		onDownloadAllMissing: onDownloadAllMissing
			? () => {
					setMenu(null);
					void onDownloadAllMissing();
				}
			: undefined,
		onEmptyTrash: onEmptyTrash
			? () => {
					setMenu(null);
					void onEmptyTrash();
				}
			: undefined,
		onOpenNotes: onOpenPaperNotes
			? () => {
					setMenu(null);
					onOpenPaperNotes(menu.path);
				}
			: undefined,
		onOpenTexPdf:
			targets.length === 1 && isTexPath(menu.path)
				? () => {
						setMenu(null);
						void openTexPdf(menu.path);
					}
				: undefined,
		onEditMeta:
			isPaperMenu && onEditPaperMeta
				? () => {
						setMenu(null);
						onEditPaperMeta(menu.path);
					}
				: undefined,
		onRereadPaper:
			isPaperMenu &&
			menuNode &&
			menuNode.kind === "directory" &&
			onRereadPaper &&
			!paperNeedsAssetDownload(
				menuNode,
				paperDirectoryMeta(
					isPaperMenu,
					vaultPath,
					menu.path,
					paperMetaByRelPath,
				),
			)
				? () => {
						setMenu(null);
						void onRereadPaper(menuNode);
					}
				: undefined,
		onAddToChat:
			!targetIsVirtual && menu.path && !menu.path.startsWith("agentero:")
				? () => {
						setMenu(null);
						addFilePathToChat(menu.path);
					}
				: undefined,
		onCreate:
			onStartCreate && createParent
				? (kind) => {
						setMenu(null);
						onStartCreate(
							kind,
							createParent,
							kind === "folder" ? folderWriteParent : undefined,
						);
					}
				: undefined,
		onCopyPath: () => copyPath(menu.path),
		onCut:
			onCutPaths && !targetIsVirtual
				? () => {
						setMenu(null);
						onCutPaths(targets);
					}
				: undefined,
		onPaste: onPasteInto
			? () => {
					setMenu(null);
					onPasteInto(menu.path);
				}
			: undefined,
		onMove: onMoveTo
			? () => {
					const anchor = { x: menu.x, y: menu.y };
					setMenu(null);
					openMovePicker(targets, anchor);
				}
			: undefined,
		onRename: onStartRename
			? () => {
					setMenu(null);
					onStartRename(menu.path);
				}
			: undefined,
		onDelete:
			onDeletePath || onDeletePaths
				? () => {
						setMenu(null);
						if (targets.length > 1 && onDeletePaths)
							void onDeletePaths(targets);
						else if (onDeletePath && targets[0]) void onDeletePath(targets[0]);
					}
				: undefined,
	};

	return { menuProps, handleContextMenuPath };
}
