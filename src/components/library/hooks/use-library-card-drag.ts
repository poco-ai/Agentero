/**
 * Drag-move for the Library card view: paper cards drag onto folders or ancestor breadcrumbs.
 *
 * Windows/Linux receive DOM drag events; macOS wry owns the
 * `NSDraggingDestination`, so the native `onDragDropEvent` channel plus a
 * DOM hit-test resolves the drop.
 * The dragged paths live in the shared vault-file-drag session so a card
 * drag can also land on a tree row and vice versa.
 */
import type { DragEvent as ReactDragEvent } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LibraryFolder } from "@/components/library/library-folders";
import type { PaperRow } from "@/components/library/library-row-utils";
import {
	folderSelectionKey,
	paperSelectionKey,
} from "@/components/library/library-selection";
import {
	subscribeTauriFileDrop,
	tauriDropPointToClient,
} from "@/lib/agent/tauri-file-drop";
import { errorText } from "@/lib/core/error";
import { dirnameOf, normalizePath } from "@/lib/core/path";
import { notifyError } from "@/lib/platform/notify";
import { joinVaultPath } from "@/lib/vault";
import {
	pdfsFromPaths,
	type ResolvedDropPdf,
	resolveDroppedPdfPaths,
	snapshotDataTransfer,
} from "@/lib/vault/external-file-drop";
import {
	dataTransferLooksLikeOsFiles,
	dataTransferLooksLikePdfs,
	dataTransferTypes,
	hasPdfExtension,
	isPdfMimeOrUti,
} from "@/lib/vault/file-accept";
import {
	beginVaultFileDrag,
	clearVaultFileDragPaths,
	endVaultFileDrag,
	LIBRARY_CARD_DRAG_TYPE,
	VAULT_FILE_DRAG_TYPE,
	vaultFileDragGeneration,
	vaultFileDragPaths,
} from "@/lib/vault/vault-file-drag";

function snapshotLooksLikePdf(
	snap: ReturnType<typeof snapshotDataTransfer>,
): boolean {
	if (snap.paths.some((path) => hasPdfExtension(path))) return true;
	return snap.files.some(
		(file) =>
			isPdfMimeOrUti(file.type) ||
			hasPdfExtension(file.name) ||
			(file.path != null && hasPdfExtension(file.path)),
	);
}

function isSelfOrDescendant(target: string, sources: string[]): boolean {
	const norm = normalizePath(target);
	return sources.some((source) => {
		const src = normalizePath(source);
		return norm === src || norm.startsWith(`${src}/`);
	});
}

function movingPathsTo(paths: string[], destDir: string): string[] {
	if (isSelfOrDescendant(destDir, paths)) return [];
	const dest = normalizePath(destDir);
	return paths.filter((path) => normalizePath(dirnameOf(path)) !== dest);
}

/** Shared session first (a tree drag), then DataTransfer for the MIME mark. */
function sessionPaths(event: ReactDragEvent): string[] | null {
	const live = vaultFileDragPaths();
	if (live?.length) return live;
	if (!dataTransferTypes(event.dataTransfer).includes(VAULT_FILE_DRAG_TYPE)) {
		return null;
	}
	return event.dataTransfer
		.getData("text/plain")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

function setMultiDragBadge(
	event: ReactDragEvent,
	count: number,
): (() => void) | null {
	if (count <= 1 || typeof document === "undefined") return null;
	if (typeof event.dataTransfer?.setDragImage !== "function") return null;
	const badge = document.createElement("div");
	badge.textContent = String(count);
	badge.style.position = "fixed";
	badge.style.top = "-9999px";
	badge.style.left = "-9999px";
	badge.style.display = "inline-flex";
	badge.style.alignItems = "center";
	badge.style.justifyContent = "center";
	badge.style.minWidth = "2rem";
	badge.style.height = "1.75rem";
	badge.style.padding = "0 0.625rem";
	badge.style.borderRadius = "9999px";
	badge.style.fontSize = "0.75rem";
	badge.style.fontWeight = "600";
	badge.style.fontVariantNumeric = "tabular-nums";
	badge.style.pointerEvents = "none";
	badge.style.background = "var(--foreground)";
	badge.style.color = "var(--background)";
	badge.style.boxShadow = "var(--shadow-overlay)";
	try {
		document.body.appendChild(badge);
		event.dataTransfer.setDragImage(badge, 16, 14);
	} catch {
		badge.remove();
		return null;
	}
	return () => badge.remove();
}

export type LibraryCardDrag = NonNullable<
	ReturnType<typeof useLibraryCardDrag>
>;

export function useLibraryCardDrag({
	enabled,
	vaultPath,
	rows,
	folders = [],
	selectedKeys,
	onDropMove,
	onDropLocalPdfs,
}: {
	enabled: boolean;
	vaultPath: string | null;
	rows: PaperRow[];
	folders?: LibraryFolder[];
	selectedKeys: ReadonlySet<string>;
	onDropMove: (paths: string[], destAbsDir: string) => void;
	onDropLocalPdfs?: (items: ResolvedDropPdf[], parentDir: string) => void;
}) {
	const { t } = useTranslation("sidebar");
	const dropOwner = useId();
	const [dropTarget, setDropTarget] = useState<string | null>(null);
	const [isDraggingPaper, setIsDraggingPaper] = useState(false);
	const rowsRef = useRef(rows);
	rowsRef.current = rows;
	const foldersRef = useRef(folders);
	foldersRef.current = folders;
	const selectedKeysRef = useRef(selectedKeys);
	selectedKeysRef.current = selectedKeys;
	const claimedGenerationRef = useRef(-1);
	const nativeDropPathsRef = useRef<string[]>([]);
	const enabledRef = useRef(enabled);
	enabledRef.current = enabled;
	const onDropLocalPdfsRef = useRef(onDropLocalPdfs);
	onDropLocalPdfsRef.current = onDropLocalPdfs;
	/** A card drag just ran: the click WebKit synthesizes after it must not open. */
	const draggedRef = useRef(false);
	const didJustDrag = useCallback(() => draggedRef.current, []);
	const dragBadgeCleanupRef = useRef<(() => void) | null>(null);

	useEffect(() => {
		const clear = () => {
			draggedRef.current = false;
		};
		window.addEventListener("pointerdown", clear, true);
		return () => window.removeEventListener("pointerdown", clear, true);
	}, []);

	const reset = useCallback(() => {
		dragBadgeCleanupRef.current?.();
		dragBadgeCleanupRef.current = null;
		setDropTarget(null);
		setIsDraggingPaper(false);
		endVaultFileDrag();
	}, []);

	const collectDragPaths = useCallback(
		(anchorKey: string, fallbackPath: string): string[] => {
			if (!vaultPath) return [];
			const selected = selectedKeysRef.current;
			if (!selected.has(anchorKey)) {
				return [joinVaultPath(vaultPath, fallbackPath)];
			}
			const paths = new Set<string>();
			for (const { paper: item } of rowsRef.current) {
				if (item.path && selected.has(paperSelectionKey(item))) {
					paths.add(joinVaultPath(vaultPath, item.path));
				}
			}
			for (const folder of foldersRef.current) {
				if (selected.has(folderSelectionKey(folder.path))) {
					paths.add(joinVaultPath(vaultPath, folder.path));
				}
			}
			return [...paths];
		},
		[vaultPath],
	);

	const startDrag = useCallback((paths: string[], event: ReactDragEvent) => {
		if (paths.length === 0) {
			event.preventDefault();
			return;
		}
		beginVaultFileDrag(paths, "library-card");
		event.dataTransfer.effectAllowed = "copyMove";
		try {
			event.dataTransfer.setData(VAULT_FILE_DRAG_TYPE, paths.join("\n"));
			event.dataTransfer.setData(LIBRARY_CARD_DRAG_TYPE, "");
			event.dataTransfer.setData("text/plain", paths.join("\n"));
		} catch {
			// some webviews restrict setData; the session still drives the drop
		}
		dragBadgeCleanupRef.current?.();
		dragBadgeCleanupRef.current = setMultiDragBadge(event, paths.length);
		if (dragBadgeCleanupRef.current) {
			const cleanup = dragBadgeCleanupRef.current;
			requestAnimationFrame(() => {
				if (dragBadgeCleanupRef.current === cleanup) {
					cleanup();
					dragBadgeCleanupRef.current = null;
				}
			});
		}
		draggedRef.current = true;
		setIsDraggingPaper(true);
	}, []);

	const finishMove = useCallback(
		(paths: string[], target: string) => {
			const generation = vaultFileDragGeneration();
			if (claimedGenerationRef.current === generation) return;
			claimedGenerationRef.current = generation;
			clearVaultFileDragPaths();
			reset();
			const moving = movingPathsTo(paths, target);
			if (moving.length === 0) return;
			onDropMove(moving, target);
		},
		[onDropMove, reset],
	);

	const onPaperDragStart = useCallback(
		(row: PaperRow, event: ReactDragEvent) => {
			const paper = row.paper;
			if (!vaultPath || !paper.path) {
				event.preventDefault();
				return;
			}
			const paths = collectDragPaths(paperSelectionKey(paper), paper.path);
			startDrag(paths, event);
		},
		[collectDragPaths, startDrag, vaultPath],
	);

	const onFolderDragStart = useCallback(
		(folder: LibraryFolder, event: ReactDragEvent) => {
			if (!vaultPath || !folder.path) {
				event.preventDefault();
				return;
			}
			const paths = collectDragPaths(
				folderSelectionKey(folder.path),
				folder.path,
			);
			startDrag(paths, event);
		},
		[collectDragPaths, startDrag, vaultPath],
	);

	const onPaperDragEnd = useCallback(() => {
		draggedRef.current = true;
		reset();
	}, [reset]);

	const onTargetDragOver = useCallback(
		(absPath: string, event: ReactDragEvent) => {
			const paths = sessionPaths(event);
			if (paths?.length) {
				if (movingPathsTo(paths, absPath).length === 0) {
					setDropTarget(null);
					return;
				}
				event.preventDefault();
				event.stopPropagation();
				event.dataTransfer.dropEffect = "move";
				setDropTarget(absPath);
				return;
			}
			const dt =
				(event.nativeEvent as DragEvent | undefined)?.dataTransfer ??
				event.dataTransfer;
			if (
				onDropLocalPdfsRef.current &&
				dataTransferLooksLikeOsFiles(dt) &&
				dataTransferLooksLikePdfs(dt)
			) {
				event.preventDefault();
				event.stopPropagation();
				event.dataTransfer.dropEffect = "copy";
				setDropTarget(absPath);
				return;
			}
			setDropTarget(null);
		},
		[],
	);

	const onTargetDragLeave = useCallback(
		(absPath: string, event: ReactDragEvent) => {
			if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
				return;
			}
			setDropTarget((prev) => (prev === absPath ? null : prev));
		},
		[],
	);

	const onTargetDrop = useCallback(
		(absPath: string, relPath: string, event: ReactDragEvent) => {
			const paths = sessionPaths(event);
			if (paths?.length) {
				event.preventDefault();
				event.stopPropagation();
				finishMove(paths, absPath);
				return;
			}
			const dropPdfs = onDropLocalPdfsRef.current;
			if (!dropPdfs) return;
			const dt =
				(event.nativeEvent as DragEvent | undefined)?.dataTransfer ??
				event.dataTransfer;
			if (!dataTransferLooksLikeOsFiles(dt) && !dataTransferLooksLikePdfs(dt)) {
				return;
			}
			const snap = snapshotDataTransfer(dt);
			if (!snapshotLooksLikePdf(snap)) return;
			event.preventDefault();
			event.stopPropagation();
			setDropTarget(null);
			void resolveDroppedPdfPaths(snap)
				.then((pdfs) => {
					if (!pdfs.length) {
						notifyError(t("importLocalPdf.dropNoPath"));
						return;
					}
					dropPdfs(pdfs, relPath || "papers");
				})
				.catch((error) => {
					notifyError(errorText(error));
				});
		},
		[finishMove, t],
	);

	const dropTargetAtPoint = useCallback(
		(position: {
			x: number;
			y: number;
		}): { absPath: string; relPath: string } | null => {
			const { x, y } = tauriDropPointToClient(position);
			const target = document
				.elementFromPoint(x, y)
				?.closest<HTMLElement>("[data-library-drop-owner]");
			if (target?.dataset.libraryDropOwner !== dropOwner) return null;
			const absPath = target.dataset.libraryDropPath;
			const relPath = target.dataset.libraryDropRel;
			return absPath ? { absPath, relPath: relPath || "papers" } : null;
		},
		[dropOwner],
	);

	// macOS / native-drop route: wry consumes DOM dragover/drop on macOS, so
	// resolve the folder or breadcrumb from the native event position. Higher
	// priority than both the Library shell and the tree handler so drops onto
	// a specific subfolder card land there instead of bubbling to scopePath.
	useEffect(() => {
		return subscribeTauriFileDrop(
			(payload) => {
				if (!enabledRef.current) return false;
				const paths = vaultFileDragPaths();
				if (paths?.length) {
					if (payload.type === "leave") {
						nativeDropPathsRef.current = [];
						setDropTarget(null);
						return false;
					}
					const target = dropTargetAtPoint(payload.position);
					if (payload.type === "enter" || payload.type === "over") {
						setDropTarget(
							target && movingPathsTo(paths, target.absPath).length > 0
								? target.absPath
								: null,
						);
						return false;
					}
					if (!target) {
						setDropTarget(null);
						return false;
					}
					finishMove(paths, target.absPath);
					// Never let an internal vault move fall through to the PDF importer.
					return true;
				}
				const dropPdfs = onDropLocalPdfsRef.current;
				if (!dropPdfs) return false;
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
				const pdfs = pdfsFromPaths(nativePaths);
				const target = dropTargetAtPoint(payload.position);
				if (payload.type === "enter" || payload.type === "over") {
					setDropTarget(target && pdfs.length > 0 ? target.absPath : null);
					return false;
				}
				nativeDropPathsRef.current = [];
				if (!target || !pdfs.length) {
					setDropTarget(null);
					return false;
				}
				setDropTarget(null);
				dropPdfs(pdfs, target.relPath);
				return true;
			},
			{ priority: 1 },
		);
	}, [dropTargetAtPoint, finishMove]);

	if (!enabled || !vaultPath) return undefined;
	return {
		didJustDrag,
		dropTarget,
		isDraggingPaper,
		onPaperDragStart,
		onFolderDragStart,
		onPaperDragEnd,
		dropTargetProps(path: string) {
			const absPath = joinVaultPath(vaultPath, path);
			const onDragOver = (event: ReactDragEvent) =>
				onTargetDragOver(absPath, event);
			return {
				"data-library-drop-owner": dropOwner,
				"data-library-drop-path": absPath,
				"data-library-drop-rel": path,
				"data-drop-active": dropTarget === absPath || undefined,
				onDragEnter: onDragOver,
				onDragOver,
				onDragLeave: (event: ReactDragEvent) =>
					onTargetDragLeave(absPath, event),
				onDrop: (event: ReactDragEvent) => onTargetDrop(absPath, path, event),
			};
		},
	};
}
