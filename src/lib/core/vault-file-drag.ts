/**
 * In-app vault drag session (file tree, Library cards). Composer image
 * overlay and Library PDF import must ignore this so a `.md` vault move is
 * not stolen.
 *
 * Flag is set on dragstart and cleared on dragend / drop. A custom MIME is
 * also written on the DataTransfer so `types` is visible during dragover
 * even when `getData` is empty. The dragged absolute paths live here too:
 * macOS wry delivers the native drop *after* DOM `dragend`, and the drop may
 * land on a different surface (tree row vs. Library folder card) than the
 * drag source, so both sides read the paths from this module.
 */

export const VAULT_FILE_DRAG_TYPE = "application/x-agentero-vault-paths";
export const LIBRARY_CARD_DRAG_TYPE = "application/x-agentero-library-card";

let active = false;
let endBound = false;
let paths: string[] = [];
let pathsExpireAt = 0;
let generation = 0;
let lastDragEndedAt = 0;
let purpose: "tree" | "library-card" = "tree";

function onGlobalEnd(): void {
	active = false;
	// WebKit fires source-side dragend before wry delivers the native drop;
	// keep the paths alive briefly so a late drop can still complete the move.
	pathsExpireAt = Date.now() + 1000;
	lastDragEndedAt = Date.now();
}

function bindGlobalEnd(): void {
	if (endBound || typeof window === "undefined") return;
	window.addEventListener("dragend", onGlobalEnd);
	window.addEventListener("drop", onGlobalEnd, true);
	endBound = true;
}

export function beginVaultFileDrag(
	dragPaths: string[] = [],
	dragPurpose: "tree" | "library-card" = "tree",
): void {
	active = true;
	paths = dragPaths;
	pathsExpireAt = Number.POSITIVE_INFINITY;
	generation++;
	purpose = dragPurpose;
	bindGlobalEnd();
}

/**
 * Where the drag started. Library-card drags use explicit folder and tab-strip targets.
 */
export function vaultFileDragPurpose(): "tree" | "library-card" {
	return purpose;
}

/** Identifies the current drag so a stale per-surface claim cannot swallow it. */
export function vaultFileDragGeneration(): number {
	return generation;
}

export function endVaultFileDrag(): void {
	active = false;
	pathsExpireAt = Date.now() + 1000;
	lastDragEndedAt = Date.now();
}

/**
 * True while a vault drag is live and for the grace window after it ends.
 * OS-file overlays use this instead of the live flag alone: wry's native
 * dragenter (carrying the dragged PDF's own path) can arrive after DOM
 * dragend, and must not flash the import overlay for an in-app move.
 */
export function isVaultFileDragRecent(): boolean {
	return active || Date.now() - lastDragEndedAt < 1000;
}

/** Dragged paths, including the brief window after DOM `dragend`. */
export function vaultFileDragPaths(): string[] | null {
	if (paths.length > 0 && Date.now() < pathsExpireAt) return paths;
	return null;
}

/** A move landed (or was cancelled): drop the retained paths immediately. */
export function clearVaultFileDragPaths(): void {
	paths = [];
	pathsExpireAt = 0;
}

export function isVaultFileDragActive(): boolean {
	return active;
}
