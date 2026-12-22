/**
 * Tree drag and drop: internal vault move between rows, plus OS PDF drop onto
 * a `papers/` org folder (import confirm happens in the parent).
 */

import {
	type DragEvent as ReactDragEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
	isPhysicalPointInRect,
	subscribeTauriFileDrop,
} from "@/lib/agent/tauri-file-drop";
import { errorText } from "@/lib/core/error";
import { dirnameOf } from "@/lib/core/path";
import { arePaperNotes, isPaperAssetPath, isPaperDirectory } from "@/lib/paper";
import { notifyError } from "@/lib/platform/notify";
import type { FileNode } from "@/lib/vault";
import {
	dataTransferHasFiles,
	pdfsFromPaths,
	resolveDroppedPdfPaths,
	snapshotDataTransfer,
} from "@/lib/vault/external-file-drop";
import { dataTransferTypes } from "@/lib/vault/file-accept";
import {
	beginVaultFileDrag,
	clearVaultFileDragPaths,
	endVaultFileDrag,
	VAULT_FILE_DRAG_TYPE,
	vaultFileDragGeneration,
	vaultFileDragPaths,
} from "@/lib/vault/vault-file-drag";
import { isVirtualTreePath } from "../tree-helpers";
import type { TreeCreateDraft, TreeRenameDraft } from "../types";

export type TreeDragDrop = {
	/** Folder row to highlight as the current drop destination. */
	dropTarget: string | null;
	handleRowDragStart: (path: string, e: ReactDragEvent) => void;
	handleRowDragOver: (path: string, e: ReactDragEvent) => void;
	handleRowDrop: (path: string, e: ReactDragEvent) => void;
	handleRowDragEnd: () => void;
};

export function useTreeDragDrop({
	byPath,
	relPathForNode,
	createDraft,
	renameDraft,
	pathsForAction,
	containerRef,
	onDropMove,
	onDropLocalPdfs,
}: {
	byPath: ReadonlyMap<string, FileNode>;
	relPathForNode: (absPath: string) => string;
	createDraft: TreeCreateDraft | null;
	renameDraft?: TreeRenameDraft | null;
	pathsForAction: (path: string) => string[];
	containerRef: { current: HTMLElement | null };
	onDropMove?: (paths: string[], targetPath: string) => void;
	onDropLocalPdfs?: (
		items: Array<{ path: string; sourceName: string }>,
		parentDir: string,
	) => void;
}): TreeDragDrop {
	const { t } = useTranslation("sidebar");
	const [dragging, setDragging] = useState<string[] | null>(null);
	const [dropTarget, setDropTarget] = useState<string | null>(null);
	const moveClaimedGenerationRef = useRef(-1);
	const nativeDropPathsRef = useRef<string[]>([]);

	/** Org folder under papers/ (not a paper unit, not virtual). */
	const isPapersOrgFolder = useCallback(
		(targetPath: string): boolean => {
			if (isVirtualTreePath(targetPath)) return false;
			const node = byPath.get(targetPath);
			if (node?.kind !== "directory") return false;
			if (isPaperDirectory(node.path, node.children)) return false;
			if (isPaperAssetPath(targetPath)) return false;
			const rel = relPathForNode(targetPath);
			return rel === "papers" || rel.startsWith("papers/");
		},
		[byPath, relPathForNode],
	);

	/** A row is a valid vault-move target if it is a real file/folder and not a dragged path or its descendant. */
	const canDrop = useCallback(
		(targetPath: string, paths: string[]): boolean => {
			if (paths.length === 0 || isVirtualTreePath(targetPath)) return false;
			const node = byPath.get(targetPath);
			if (!node) return false;
			const norm = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
			return !paths.some((d) => {
				const dn = d.replace(/\\/g, "/").replace(/\/+$/, "");
				return norm === dn || norm.startsWith(`${dn}/`);
			});
		},
		[byPath],
	);

	const handleRowDragStart = useCallback(
		(path: string, e: ReactDragEvent) => {
			if (createDraft || renameDraft || isVirtualTreePath(path)) {
				e.preventDefault();
				return;
			}
			const paths = pathsForAction(path);
			setDragging(paths);
			beginVaultFileDrag(paths);
			e.dataTransfer.effectAllowed = "move";
			try {
				e.dataTransfer.setData(VAULT_FILE_DRAG_TYPE, paths.join("\n"));
				e.dataTransfer.setData("text/plain", paths.join("\n"));
			} catch {
				// some webviews restrict setData; state still drives the drop
			}
		},
		[createDraft, renameDraft, pathsForAction],
	);

	/**
	 * Folder an item lands in when dropped on this row. Notes enter a paper
	 * unit; anything else treats the paper row like a plain file and lands in
	 * its parent folder. Only a plain/org directory takes every item into itself.
	 */
	const dropDirFor = useCallback(
		(path: string, paths: string[]): string => {
			const node = byPath.get(path);
			if (
				node?.kind === "directory" &&
				(!isPaperDirectory(node.path, node.children) ||
					arePaperNotes(paths, (dragged) => byPath.get(dragged)))
			) {
				return path;
			}
			return dirnameOf(path) ?? path;
		},
		[byPath],
	);

	const handleRowDragOver = useCallback(
		(path: string, e: ReactDragEvent) => {
			// The drag may have started on a Library card; the shared session
			// carries those paths while local `dragging` stays null.
			const activeDrag = dragging ?? vaultFileDragPaths();
			// Internal vault move takes priority while a tree drag is active.
			if (activeDrag?.length && canDrop(path, activeDrag)) {
				e.preventDefault();
				e.dataTransfer.dropEffect = "move";
				const highlightPath = dropDirFor(path, activeDrag);
				if (dropTarget !== highlightPath) {
					setDropTarget(highlightPath);
				}
				return;
			}
			// OS PDF → import parent (only when not mid vault-move).
			if (
				!activeDrag?.length &&
				onDropLocalPdfs &&
				dataTransferHasFiles(e.dataTransfer) &&
				isPapersOrgFolder(path)
			) {
				e.preventDefault();
				e.stopPropagation();
				e.dataTransfer.dropEffect = "copy";
				if (dropTarget !== path) setDropTarget(path);
				return;
			}
			if (dropTarget) setDropTarget(null);
		},
		[
			dragging,
			dropTarget,
			canDrop,
			onDropLocalPdfs,
			isPapersOrgFolder,
			dropDirFor,
		],
	);

	const finishVaultMove = useCallback(
		(paths: string[], targetPath: string) => {
			const generation = vaultFileDragGeneration();
			if (moveClaimedGenerationRef.current === generation) return;
			moveClaimedGenerationRef.current = generation;
			clearVaultFileDragPaths();
			setDragging(null);
			setDropTarget(null);
			endVaultFileDrag();
			if (!onDropMove || !canDrop(targetPath, paths)) return;
			const destDir = dropDirFor(targetPath, paths);
			// Skip items already in the destination folder; moving them would be a no-op.
			const movingPaths = paths.filter((p) => dirnameOf(p) !== destDir);
			if (movingPaths.length === 0) return;
			onDropMove(movingPaths, destDir);
		},
		[onDropMove, canDrop, dropDirFor],
	);

	const handleRowDrop = useCallback(
		(path: string, e: ReactDragEvent) => {
			const markedVault = dataTransferTypes(e.dataTransfer).includes(
				VAULT_FILE_DRAG_TYPE,
			);
			// Read the shared session first: the drag may have started on a
			// Library card, so local `dragging` state knows nothing about it.
			const vaultMovePaths =
				vaultFileDragPaths() ?? (dragging?.length ? dragging : null);
			if (vaultMovePaths || markedVault) {
				e.preventDefault();
				const paths =
					vaultMovePaths ??
					e.dataTransfer
						.getData("text/plain")
						.split(/\r?\n/)
						.map((line) => line.trim())
						.filter(Boolean);
				finishVaultMove(paths, path);
				return;
			}

			setDragging(null);
			setDropTarget(null);
			endVaultFileDrag();

			// External PDF drop onto papers/ org folder → background import in App.
			// Snapshot DataTransfer **now** (WKWebView clears it after the handler).
			// Prefer nativeEvent — React synthetic DataTransfer can hide FileList.
			// Path-less Files are staged via Host `paper_stage_import_file`.
			if (
				onDropLocalPdfs &&
				dataTransferHasFiles(e.dataTransfer) &&
				isPapersOrgFolder(path)
			) {
				e.preventDefault();
				e.stopPropagation();
				const dest = relPathForNode(path) || "papers";
				const nativeDt =
					(e.nativeEvent as DragEvent | undefined)?.dataTransfer ??
					e.dataTransfer;
				const snap = snapshotDataTransfer(nativeDt);
				void (async () => {
					try {
						const pdfs = await resolveDroppedPdfPaths(snap);
						if (!pdfs.length) {
							notifyError(t("importLocalPdf.dropNoPath"));
							return;
						}
						onDropLocalPdfs(pdfs, dest);
					} catch (err) {
						notifyError(errorText(err));
					}
				})();
			}
		},
		[
			dragging,
			finishVaultMove,
			onDropLocalPdfs,
			relPathForNode,
			isPapersOrgFolder,
			t,
		],
	);

	/** Innermost tree row under a native drag position, if any. */
	const rowPathAtPoint = useCallback(
		(position: { x: number; y: number }): string | null => {
			const container = containerRef.current;
			if (!container) return null;
			let targetPath: string | null = null;
			for (const row of container.querySelectorAll("[data-path]")) {
				if (!(row instanceof HTMLElement)) continue;
				if (!isPhysicalPointInRect(position, row.getBoundingClientRect())) {
					continue;
				}
				const next = row.dataset.path;
				if (next) targetPath = next;
			}
			return targetPath;
		},
		[containerRef],
	);

	/**
	 * macOS-only route. wry overrides the WKWebView `NSDraggingDestination`
	 * protocol and Tauri's handler always returns true, so wry never forwards to
	 * `super` and the page receives no DOM dragover/drop — even for a drag that
	 * started inside the tree. Windows/Linux gate these events on a real file
	 * list, so in-app drags there keep flowing through the DOM handlers above.
	 */
	useEffect(() => {
		return subscribeTauriFileDrop((payload) => {
			const vaultPaths = vaultFileDragPaths();
			if (vaultPaths?.length) {
				if (payload.type === "leave") {
					nativeDropPathsRef.current = [];
					setDropTarget(null);
					return false;
				}
				const targetPath = rowPathAtPoint(payload.position);
				if (payload.type === "enter" || payload.type === "over") {
					setDropTarget(
						targetPath && canDrop(targetPath, vaultPaths)
							? dropDirFor(targetPath, vaultPaths)
							: null,
					);
					return false;
				}
				if (payload.type !== "drop") return false;
				if (targetPath) finishVaultMove(vaultPaths, targetPath);
				else {
					setDragging(null);
					setDropTarget(null);
					endVaultFileDrag();
				}
				nativeDropPathsRef.current = [];
				// Never let an internal file move fall through to the importer.
				return true;
			}

			if (payload.type === "leave") {
				nativeDropPathsRef.current = [];
				setDropTarget(null);
				return false;
			}
			if (payload.type === "enter") {
				nativeDropPathsRef.current = payload.paths;
			}
			const nativePaths =
				payload.type === "drop" ? payload.paths : nativeDropPathsRef.current;
			const pdfs = onDropLocalPdfs ? pdfsFromPaths(nativePaths) : [];
			const targetPath = rowPathAtPoint(payload.position);
			if (payload.type === "enter" || payload.type === "over") {
				setDropTarget(
					targetPath &&
						pdfs.length > 0 &&
						onDropLocalPdfs &&
						isPapersOrgFolder(targetPath)
						? targetPath
						: null,
				);
				return false;
			}
			nativeDropPathsRef.current = [];
			if (
				payload.type !== "drop" ||
				!targetPath ||
				!pdfs.length ||
				!onDropLocalPdfs ||
				!isPapersOrgFolder(targetPath)
			) {
				return false;
			}
			setDropTarget(null);
			onDropLocalPdfs(pdfs, relPathForNode(targetPath) || "papers");
			return true;
		});
	}, [
		finishVaultMove,
		rowPathAtPoint,
		canDrop,
		dropDirFor,
		onDropLocalPdfs,
		isPapersOrgFolder,
		relPathForNode,
	]);

	const handleRowDragEnd = useCallback(() => {
		setDragging(null);
		setDropTarget(null);
		endVaultFileDrag();
	}, []);

	return {
		dropTarget,
		handleRowDragStart,
		handleRowDragOver,
		handleRowDrop,
		handleRowDragEnd,
	};
}
