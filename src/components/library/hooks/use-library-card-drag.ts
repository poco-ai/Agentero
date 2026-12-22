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
import type { PaperRow } from "@/components/library/library-row-utils";
import { paperSelectionKey } from "@/components/library/library-selection";
import { subscribeTauriFileDrop } from "@/lib/agent/tauri-file-drop";
import { dirnameOf, normalizePath } from "@/lib/core/path";
import type { PaperLibraryRow } from "@/lib/paper";
import { isWindows } from "@/lib/platform/tauri";
import { joinVaultPath } from "@/lib/vault";
import { dataTransferTypes } from "@/lib/vault/file-accept";
import {
	beginVaultFileDrag,
	clearVaultFileDragPaths,
	endVaultFileDrag,
	LIBRARY_CARD_DRAG_TYPE,
	VAULT_FILE_DRAG_TYPE,
	vaultFileDragGeneration,
	vaultFileDragPaths,
} from "@/lib/vault/vault-file-drag";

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

export type LibraryCardDrag = NonNullable<
	ReturnType<typeof useLibraryCardDrag>
>;

export function useLibraryCardDrag({
	enabled,
	vaultPath,
	rows,
	selectedKeys,
	onDropMove,
}: {
	enabled: boolean;
	vaultPath: string | null;
	rows: PaperRow[];
	selectedKeys: ReadonlySet<string>;
	onDropMove: (paths: string[], destAbsDir: string) => void;
}) {
	const dropOwner = useId();
	const [dropTarget, setDropTarget] = useState<string | null>(null);
	const [isDraggingPaper, setIsDraggingPaper] = useState(false);
	const rowsRef = useRef(rows);
	rowsRef.current = rows;
	const selectedKeysRef = useRef(selectedKeys);
	selectedKeysRef.current = selectedKeys;
	const claimedGenerationRef = useRef(-1);
	const enabledRef = useRef(enabled);
	enabledRef.current = enabled;
	/** A card drag just ran: the click WebKit synthesizes after it must not open. */
	const draggedRef = useRef(false);
	const didJustDrag = useCallback(() => draggedRef.current, []);

	useEffect(() => {
		const clear = () => {
			draggedRef.current = false;
		};
		window.addEventListener("pointerdown", clear, true);
		return () => window.removeEventListener("pointerdown", clear, true);
	}, []);

	const reset = useCallback(() => {
		setDropTarget(null);
		setIsDraggingPaper(false);
		endVaultFileDrag();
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
			const key = paperSelectionKey(paper);
			const batch = selectedKeysRef.current.has(key)
				? rowsRef.current
						.filter(({ paper: item }) =>
							selectedKeysRef.current.has(paperSelectionKey(item)),
						)
						.map(({ paper: item }) => item)
				: [paper];
			const paths = batch
				.map((item: PaperLibraryRow) =>
					item.path ? joinVaultPath(vaultPath, item.path) : null,
				)
				.filter((path): path is string => Boolean(path));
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
			draggedRef.current = true;
			setIsDraggingPaper(true);
		},
		[vaultPath],
	);

	const onPaperDragEnd = useCallback(() => {
		draggedRef.current = true;
		reset();
	}, [reset]);

	const onTargetDragOver = useCallback(
		(absPath: string, event: ReactDragEvent) => {
			const paths = sessionPaths(event);
			if (!paths?.length || movingPathsTo(paths, absPath).length === 0) {
				setDropTarget(null);
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			event.dataTransfer.dropEffect = "move";
			setDropTarget(absPath);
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
		(absPath: string, event: ReactDragEvent) => {
			const paths = sessionPaths(event);
			if (!paths?.length) return;
			event.preventDefault();
			event.stopPropagation();
			finishMove(paths, absPath);
		},
		[finishMove],
	);

	const dropPathAtPoint = useCallback(
		(position: { x: number; y: number }): string | null => {
			const scale = isWindows() ? window.devicePixelRatio || 1 : 1;
			const target = document
				.elementFromPoint(position.x / scale, position.y / scale)
				?.closest<HTMLElement>("[data-library-drop-owner]");
			return target?.dataset.libraryDropOwner === dropOwner
				? (target.dataset.libraryDropPath ?? null)
				: null;
		},
		[dropOwner],
	);

	// macOS route: wry consumes the DOM dragover/drop, so resolve the folder
	// or breadcrumb from the native event position. Runs only while this view is live.
	// Higher priority than the tree handler: each Library target owns its position,
	// while drops elsewhere fall through to the tree (or cancel there).
	useEffect(() => {
		return subscribeTauriFileDrop(
			(payload) => {
				if (!enabledRef.current) return false;
				const paths = vaultFileDragPaths();
				if (!paths?.length) return false;
				if (payload.type === "leave") {
					setDropTarget(null);
					return false;
				}
				const target = dropPathAtPoint(payload.position);
				if (payload.type === "enter" || payload.type === "over") {
					setDropTarget(
						target && movingPathsTo(paths, target).length > 0 ? target : null,
					);
					return false;
				}
				if (!target) {
					setDropTarget(null);
					return false;
				}
				finishMove(paths, target);
				// Never let an internal vault move fall through to the PDF importer.
				return true;
			},
			{ priority: 1 },
		);
	}, [dropPathAtPoint, finishMove]);

	if (!enabled || !vaultPath) return undefined;
	return {
		didJustDrag,
		dropTarget,
		isDraggingPaper,
		onPaperDragStart,
		onPaperDragEnd,
		dropTargetProps(path: string) {
			const absPath = joinVaultPath(vaultPath, path);
			const onDragOver = (event: ReactDragEvent) =>
				onTargetDragOver(absPath, event);
			return {
				"data-library-drop-owner": dropOwner,
				"data-library-drop-path": absPath,
				"data-drop-active": dropTarget === absPath || undefined,
				onDragEnter: onDragOver,
				onDragOver,
				onDragLeave: (event: ReactDragEvent) =>
					onTargetDragLeave(absPath, event),
				onDrop: (event: ReactDragEvent) => onTargetDrop(absPath, event),
			};
		},
	};
}
