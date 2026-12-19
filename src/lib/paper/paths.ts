import { joinPath, normalizePath, sameRelPaperPath } from "@/lib/core/path";

/** A catalog ID can span multiple folders. Match every supplied key so a
 * moved or replaced row cannot receive edits meant for another copy. */
export function matchesCatalogPaper(
	row: { id: string; path: string },
	ref: { id?: string; path?: string },
): boolean {
	if (ref.id && ref.id !== row.id) return false;
	return ref.path ? sameRelPaperPath(row.path, ref.path) : !!ref.id;
}

/** True when path is the `papers` directory itself (Vault-relative or absolute). */
export function isPapersRoot(path: string | null): boolean {
	if (!path) return false;
	const norm = normalizePath(path);
	return /(^|\/)papers$/i.test(norm);
}

/**
 * True when path is somewhere under a `papers` root (not the root itself).
 * Absolute: `…/papers/…` ; Vault-relative: `papers/…`.
 */
export function isUnderPapers(path: string | null): boolean {
	if (!path || isPapersRoot(path)) return false;
	const norm = normalizePath(path);
	return /(^|\/)papers\//i.test(norm);
}

/** User-facing extras under a paper unit (`{paper}/attachments/…`). */
export const PAPER_ATTACHMENTS_DIR = "attachments";

/**
 * Directories that live inside a paper unit. They are never nested-paper
 * candidates, and writes under them do not change catalog rows.
 */
export const PAPER_INTERNAL_DIR_NAMES = [
	"source",
	"assets",
	"marks",
	PAPER_ATTACHMENTS_DIR,
	"translations",
] as const;

export function isPaperInternalDirName(
	name: string | null | undefined,
): boolean {
	if (!name) return false;
	return (PAPER_INTERNAL_DIR_NAMES as readonly string[]).includes(
		name.toLowerCase(),
	);
}

export function isPaperAttachmentsDirName(
	name: string | null | undefined,
): boolean {
	return name?.toLowerCase() === PAPER_ATTACHMENTS_DIR;
}

/**
 * True when path is inside a paper folder's internal dirs
 * (`<paper>/source|assets|marks|attachments|translations/…`). Highlight, LaTeX,
 * image, attachment, and translation writes there never change catalog rows,
 * so they must not trigger library refreshes.
 */
export function isPaperAssetPath(path: string | null): boolean {
	if (!path) return false;
	const norm = normalizePath(path);
	return /(^|\/)papers\/.+?\/(source|assets|marks|attachments|translations)(\/|$)/i.test(
		norm,
	);
}

/** `<paperDir>/NOTES.md` — structured notes for the paper. */
export function notesPathForPaper(paperDir: string): string {
	return joinPath(paperDir, "NOTES.md");
}
